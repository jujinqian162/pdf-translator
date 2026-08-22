import { loadPdfJs } from 'obsidian';
import {
	BlockKind,
	ParsedPage,
	SourceBlock,
	SourceRect,
	SourceSegment,
} from './types';

interface PdfJsLibrary {
	getDocument(source: { data: Uint8Array }): PdfLoadingTask;
}

export interface PdfLoadingTask {
	promise: Promise<PdfDocument>;
	destroy(): Promise<void>;
}

export interface PdfDocument {
	numPages: number;
	getPage(pageNumber: number): Promise<PdfPage>;
	destroy(): Promise<void>;
}

interface PdfRenderTask {
	promise: Promise<void>;
}

interface PdfViewport {
	width: number;
	height: number;
	convertToViewportRectangle(
		rect: [number, number, number, number],
	): [number, number, number, number];
}

export interface PdfPage {
	getViewport(options: { scale: number }): PdfViewport;
	getTextContent(): Promise<{ items: unknown[] }>;
	render(options: {
		canvasContext: CanvasRenderingContext2D;
		viewport: PdfViewport;
	}): PdfRenderTask;
	cleanup(): void;
}

interface PdfTextItem {
	str: string;
	transform: [number, number, number, number, number, number];
	width: number;
	height: number;
	hasEOL?: boolean;
}

interface LayoutItem {
	text: string;
	fontSize: number;
	rect: SourceRect;
	hasEOL: boolean;
}

interface TextLine {
	items: LayoutItem[];
	text: string;
	left: number;
	top: number;
	right: number;
	height: number;
	fontSize: number;
}

interface BlockDraft {
	kind: BlockKind;
	lines: TextLine[];
}

interface PositionedText {
	start: number;
	end: number;
	rect: SourceRect;
}

interface TextRange {
	start: number;
	end: number;
}

export async function openPdf(data: ArrayBuffer): Promise<{
	document: PdfDocument;
	loadingTask: PdfLoadingTask;
}> {
	const pdfJs = (await loadPdfJs()) as PdfJsLibrary;
	const loadingTask = pdfJs.getDocument({ data: new Uint8Array(data) });
	return { document: await loadingTask.promise, loadingTask };
}

export async function parsePdf(document: PdfDocument): Promise<ParsedPage[]> {
	const pages: ParsedPage[] = [];
	for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
		const page = await document.getPage(pageNumber);
		pages.push(await parsePage(page, pageNumber));
	}
	return pages;
}

export async function renderPdfPage(
	page: PdfPage,
	canvas: HTMLCanvasElement,
	displayWidth: number,
): Promise<number> {
	const ownerWindow = canvas.ownerDocument.defaultView;
	const pixelRatio = Math.min(ownerWindow?.devicePixelRatio ?? 1, 2);
	const baseViewport = page.getViewport({ scale: 1 });
	const displayScale = Math.max(1.4, displayWidth / baseViewport.width);
	const viewport = page.getViewport({ scale: displayScale * pixelRatio });
	const context = canvas.getContext('2d');
	if (!context) {
		throw new Error('Unable to create the PDF canvas.');
	}

	canvas.width = Math.ceil(viewport.width);
	canvas.height = Math.ceil(viewport.height);
	await page.render({ canvasContext: context, viewport }).promise;
	return canvas.width;
}

async function parsePage(page: PdfPage, pageNumber: number): Promise<ParsedPage> {
	const viewport = page.getViewport({ scale: 1 });
	const textContent = await page.getTextContent();
	const items = textContent.items
		.filter(isTextItem)
		.map((item) => toLayoutItem(item, viewport))
		.filter((item): item is LayoutItem => item !== null);
	const lines = buildLines(items).filter((line) => !isPageNumber(line));
	const drafts = buildBlocks(lines);
	const blocks = drafts
		.map((draft, index) => createBlock(pageNumber, index, draft))
		.filter((block): block is SourceBlock => block !== null);

	return {
		pageNumber,
		width: viewport.width,
		height: viewport.height,
		blocks,
		segments: blocks.flatMap(({ segments }) => segments),
	};
}

function toLayoutItem(item: PdfTextItem, viewport: PdfViewport): LayoutItem | null {
	const text = normalizeText(item.str);
	if (!text || isRotated(item.transform)) {
		return null;
	}

	const fontSize = Math.max(
		Math.hypot(item.transform[2], item.transform[3]),
		item.height,
		1,
	);
	const [x1, y1, x2, y2] = viewport.convertToViewportRectangle([
		item.transform[4],
		item.transform[5],
		item.transform[4] + item.width,
		item.transform[5] + fontSize,
	]);

	return {
		text,
		fontSize,
		hasEOL: item.hasEOL === true,
		rect: {
			left: (Math.min(x1, x2) / viewport.width) * 100,
			top: (Math.min(y1, y2) / viewport.height) * 100,
			width: (Math.abs(x2 - x1) / viewport.width) * 100,
			height: (Math.abs(y2 - y1) / viewport.height) * 100,
		},
	};
}

function buildLines(items: LayoutItem[]): TextLine[] {
	const lines: TextLine[] = [];
	let current: LayoutItem[] = [];
	let forceNewLine = false;

	for (const item of items) {
		if (
			current.length > 0 &&
			(forceNewLine || !sharesBaseline(current[current.length - 1] ?? item, item))
		) {
			lines.push(createLine(current));
			current = [];
		}
		current.push(item);
		forceNewLine = item.hasEOL;
	}
	if (current.length > 0) {
		lines.push(createLine(current));
	}

	return lines;
}

function createLine(items: LayoutItem[]): TextLine {
	let text = '';
	for (const item of items) {
		if (text && needsSpace(text, item.text)) {
			text += ' ';
		}
		text += item.text;
	}
	const left = Math.min(...items.map(({ rect }) => rect.left));
	const top = Math.min(...items.map(({ rect }) => rect.top));
	const right = Math.max(...items.map(({ rect }) => rect.left + rect.width));
	const height = Math.max(...items.map(({ rect }) => rect.height));
	const fontSize = Math.max(...items.map((item) => item.fontSize));
	return { items, text, left, top, right, height, fontSize };
}

function buildBlocks(lines: TextLine[]): BlockDraft[] {
	if (lines.length === 0) {
		return [];
	}
	const bodyFontSize = median(
		lines.filter((line) => line.text.length > 12).map((line) => line.fontSize),
	);
	const bodyLineHeight = median(lines.map((line) => line.height));
	const blocks: BlockDraft[] = [];

	for (const line of lines) {
		const lineKind = classifyLine(line, bodyFontSize);
		const previousBlock = blocks[blocks.length - 1];
		const previousLine = previousBlock?.lines[previousBlock.lines.length - 1];
		if (
			!previousBlock ||
			!previousLine ||
			startsNewBlock(previousBlock, previousLine, line, lineKind, bodyLineHeight)
		) {
			blocks.push({ kind: lineKind, lines: [line] });
		} else {
			previousBlock.lines.push(line);
		}
	}

	return blocks;
}

function startsNewBlock(
	block: BlockDraft,
	previous: TextLine,
	line: TextLine,
	lineKind: BlockKind,
	bodyLineHeight: number,
): boolean {
	if (lineKind === 'heading' || lineKind === 'display-math' || lineKind === 'list-item') {
		return true;
	}
	if (block.kind === 'heading' || block.kind === 'display-math') {
		return true;
	}
	if (block.kind === 'list-item') {
		return !isListContinuation(block.lines[0] ?? previous, previous, line);
	}

	const verticalGap = line.top - (previous.top + previous.height);
	if (line.top < previous.top - previous.height * 0.4) {
		return true;
	}
	if (verticalGap > Math.max(bodyLineHeight * 0.78, 0.75)) {
		return true;
	}
	if (
		endsSentence(previous.text) &&
		Math.abs(line.left - previous.left) > 3.2 &&
		previous.right - previous.left < 65
	) {
		return true;
	}
	return false;
}

function createBlock(
	pageNumber: number,
	blockIndex: number,
	draft: BlockDraft,
): SourceBlock | null {
	const blockId = `p${String(pageNumber).padStart(3, '0')}-b${String(blockIndex + 1).padStart(3, '0')}`;
	const { text, positioned } = buildBlockText(draft.lines);
	if (!text) {
		return null;
	}

	const ranges = draft.kind === 'heading' || draft.kind === 'display-math'
		? [{ start: 0, end: text.length }]
		: splitSentences(text);
	const segments = ranges
		.map((range, segmentIndex) =>
			createSegment(pageNumber, blockId, segmentIndex, range, text, positioned),
		)
		.filter((segment): segment is SourceSegment => segment !== null);
	if (segments.length === 0) {
		return null;
	}

	return { id: blockId, pageNumber, kind: draft.kind, segments };
}

function buildBlockText(lines: TextLine[]): {
	text: string;
	positioned: PositionedText[];
} {
	let text = '';
	const positioned: PositionedText[] = [];

	for (const [lineIndex, line] of lines.entries()) {
		for (const [itemIndex, item] of line.items.entries()) {
			const firstOnLine = itemIndex === 0;
			if (
				text &&
				firstOnLine &&
				lineIndex > 0 &&
				text.endsWith('-') &&
				startsLowercase(item.text)
			) {
				text = text.slice(0, -1);
				const previous = positioned[positioned.length - 1];
				if (previous) {
					previous.end = Math.max(previous.start, previous.end - 1);
				}
			} else if (text && needsSpace(text, item.text)) {
				text += ' ';
			}
			const start = text.length;
			text += item.text;
			positioned.push({ start, end: text.length, rect: item.rect });
		}
	}

	return { text: text.trim(), positioned };
}

function createSegment(
	pageNumber: number,
	blockId: string,
	segmentIndex: number,
	range: TextRange,
	blockText: string,
	items: PositionedText[],
): SourceSegment | null {
	const text = blockText.slice(range.start, range.end).trim();
	if (!text) {
		return null;
	}

	const rects: SourceRect[] = [];
	for (const item of items) {
		const overlapStart = Math.max(range.start, item.start);
		const overlapEnd = Math.min(range.end, item.end);
		if (overlapStart >= overlapEnd) {
			continue;
		}
		const itemLength = Math.max(item.end - item.start, 1);
		const startRatio = (overlapStart - item.start) / itemLength;
		const endRatio = (overlapEnd - item.start) / itemLength;
		rects.push({
			left: item.rect.left + item.rect.width * startRatio,
			top: item.rect.top,
			width: Math.max(item.rect.width * (endRatio - startRatio), 0.25),
			height: Math.max(item.rect.height, 0.65),
		});
	}

	return {
		id: `${blockId}-s${String(segmentIndex + 1).padStart(3, '0')}`,
		blockId,
		pageNumber,
		text,
		rects,
	};
}

function classifyLine(line: TextLine, bodyFontSize: number): BlockKind {
	const text = line.text.trim();
	if (isListStart(text)) {
		return 'list-item';
	}
	if (isFormulaLine(text)) {
		return 'display-math';
	}
	if (
		line.fontSize > bodyFontSize * 1.16 ||
		(/^\d+(?:\.\d+)*\s+\p{Lu}/u.test(text) && text.length < 110) ||
		(isMostlyUppercase(text) && text.length < 140)
	) {
		return 'heading';
	}
	return 'paragraph';
}

function isFormulaLine(text: string): boolean {
	if (text.length < 3 || text.length > 180) {
		return false;
	}
	const compact = text.replace(/\s/gu, '');
	const mathSymbols = compact.match(/[=<>≤≥∥∑∏∫√±×÷∈∉⊂⊆∞^_{}]/gu)?.length ?? 0;
	const letters = compact.match(/\p{L}/gu)?.length ?? 0;
	return mathSymbols >= 2 && letters / compact.length < 0.58;
}

function isListStart(text: string): boolean {
	return /^(?:[•●▪◦]|[-–—])\s*/u.test(text);
}

function isListContinuation(first: TextLine, previous: TextLine, line: TextLine): boolean {
	if (line.top < previous.top) {
		return false;
	}
	return line.left >= first.left - 0.5 && line.top - previous.top < previous.height * 2.2;
}

function sharesBaseline(previous: LayoutItem, current: LayoutItem): boolean {
	const tolerance = Math.max(previous.rect.height, current.rect.height) * 0.58;
	return Math.abs(previous.rect.top - current.rect.top) <= tolerance;
}

function isPageNumber(line: TextLine): boolean {
	return /^\d{1,3}$/u.test(line.text.trim()) && (line.top < 5 || line.top > 92);
}

function isRotated(transform: PdfTextItem['transform']): boolean {
	return Math.abs(transform[1]) > Math.abs(transform[0]) * 0.65;
}

function splitSentences(text: string): TextRange[] {
	const ranges: TextRange[] = [];
	let start = 0;

	for (let index = 0; index < text.length; index += 1) {
		const character = text[index];
		if (!character || !isSentenceEnd(text, index, character)) {
			continue;
		}
		let end = index + 1;
		while (end < text.length && isClosingMark(text[end] ?? '')) {
			end += 1;
		}
		ranges.push({ start, end });
		start = end;
		while (start < text.length && /\s/u.test(text[start] ?? '')) {
			start += 1;
		}
		index = start - 1;
	}
	if (start < text.length) {
		ranges.push({ start, end: text.length });
	}
	return ranges;
}

function isSentenceEnd(text: string, index: number, character: string): boolean {
	if ('!?。！？'.includes(character)) {
		return true;
	}
	if (character !== '.') {
		return false;
	}
	const previous = text[index - 1] ?? '';
	const next = text[index + 1] ?? '';
	if (/\d/u.test(previous) && /\d/u.test(next)) {
		return false;
	}
	const prefix = text.slice(Math.max(0, index - 8), index + 1).toLowerCase();
	const abbreviations = ['e.g.', 'i.e.', 'fig.', 'eq.', 'ref.', 'dr.', 'mr.', 'mrs.', 'vs.'];
	if (abbreviations.some((value) => prefix.endsWith(value)) || prefix.endsWith('et al.')) {
		return false;
	}
	return !next || /\s/u.test(next) || isClosingMark(next);
}

function isClosingMark(character: string): boolean {
	return ['"', "'", '”', '’', ')', ']'].includes(character);
}

function endsSentence(text: string): boolean {
	return /[.!?。！？][”’"')\]]?$/u.test(text.trim());
}

function isMostlyUppercase(text: string): boolean {
	const letters = [...text].filter((character) => /\p{L}/u.test(character));
	if (letters.length < 3) {
		return false;
	}
	const uppercase = letters.filter((character) => character === character.toUpperCase());
	return uppercase.length / letters.length > 0.82;
}

function startsLowercase(text: string): boolean {
	return /^\p{Ll}/u.test(text);
}

function needsSpace(current: string, next: string): boolean {
	const last = current[current.length - 1] ?? '';
	const first = next[0] ?? '';
	return !'-/([{'.includes(last) && !'.,;:!?%)]}'.includes(first);
}

function normalizeText(text: string): string {
	const cleaned = [...text]
		.map((character) => {
			const codePoint = character.codePointAt(0) ?? 0;
			return codePoint < 32 && !/\s/u.test(character) ? '' : character;
		})
		.join('');
	return cleaned.replace(/\s+/gu, ' ').trim();
}

function median(values: number[]): number {
	if (values.length === 0) {
		return 1;
	}
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	const value = sorted[middle];
	return value ?? 1;
}

function isTextItem(value: unknown): value is PdfTextItem {
	if (!isRecord(value)) {
		return false;
	}
	return (
		typeof value.str === 'string' &&
		typeof value.width === 'number' &&
		typeof value.height === 'number' &&
		Array.isArray(value.transform) &&
		value.transform.length >= 6 &&
		value.transform.every((item) => typeof item === 'number') &&
		(value.hasEOL === undefined || typeof value.hasEOL === 'boolean')
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}
