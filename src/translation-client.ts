import { requestUrl } from 'obsidian';
import { RuntimeConfig } from './runtime-config';
import {
	BlockKind,
	ParsedPage,
	SourceBlock,
	SourceSegment,
	TranslationBlock,
	TranslationDocument,
	TranslationSegment,
} from './types';

export interface PageTranslationContext {
	title: string;
	abstract: string;
	previousPageText: string;
}

const BLOCK_KINDS = new Set<BlockKind>([
	'heading',
	'paragraph',
	'list-item',
	'display-math',
]);

const SYSTEM_PROMPT = `You are a professional academic paper translator and mathematical typesetter. Translate only the requested current page into Simplified Chinese.

The user message contains document context, structured text extracted from the current PDF page, and a high-resolution image of that same page. The title, abstract, and previous-page text are context only: never include translations of them unless they also occur in a current-page segment.

The PDF image is the authoritative source for mathematics and layout. PDF-extracted text can split one visual equation across several blocks and can lose accents, bars, hats, subscripts, superscripts, delimiters, and special symbols. Inspect the image and reconstruct every expression faithfully instead of copying corrupted extraction characters.

You may merge adjacent source blocks and segments when the image shows that they form one visual paragraph or equation. A merged output block lists every covered sourceBlockId, and a merged output segment lists every covered sourceSegmentId. Every source block id and source segment id must occur exactly once in the response. Never merge unrelated prose.

Preserve variable names and mathematical meaning exactly. Use valid LaTeX inside $...$ for inline math and $$...$$ for display math. For a display equation, return the complete equation as one $$...$$ expression, including its equation number with \\tag{...} when visible. Preserve headings, paragraph boundaries, list items, citations, URLs, and proper nouns. Repair PDF line-wrap hyphenation.

The response itself is JSON. Every LaTeX backslash MUST therefore be escaped as two backslashes in the raw JSON. For example, beta must appear in raw JSON as "$\\\\beta$", not "$\\beta$". Never use JSON control escapes such as \\b, \\f, \\t, or \\r as LaTeX backslashes.

Translation strings may contain plain text and LaTeX delimiters only; do not use Markdown headings, bullets, code fences, HTML, ANSI escapes, or commentary.

Return JSON only in this exact shape: {"blocks":[{"sourceBlockIds":["p001-b001"],"kind":"paragraph","segments":[{"sourceSegmentIds":["p001-b001-s001"],"translation":"..."}]}]}.`;

export async function translatePage(
	config: RuntimeConfig,
	page: ParsedPage,
	context: PageTranslationContext,
	pageImageDataUrl: string,
): Promise<TranslationDocument> {
	if (page.blocks.length === 0) {
		throw new Error(`No extractable text was found on page ${page.pageNumber}.`);
	}

	const endpoint = config.baseUrl.endsWith('/chat/completions')
		? config.baseUrl
		: `${config.baseUrl}/chat/completions`;
	const response = await requestUrl({
		url: endpoint,
		method: 'POST',
		contentType: 'application/json',
		headers: {
			Authorization: `Bearer ${config.apiKey}`,
		},
		body: JSON.stringify({
			model: config.modelId,
			stream: false,
			max_tokens: 16_384,
			response_format: { type: 'json_object' },
			messages: [
				{ role: 'system', content: SYSTEM_PROMPT },
				{
					role: 'user',
					content: [
						{
							type: 'text',
							text: JSON.stringify({
								context,
								currentPage: serializePage(page),
							}),
						},
						{
							type: 'image_url',
							image_url: {
								url: pageImageDataUrl,
								detail: 'high',
							},
						},
					],
				},
			],
		}),
		throw: false,
	});

	if (response.status < 200 || response.status >= 300) {
		throw new Error(
			`Translation request for page ${page.pageNumber} failed with HTTP ${response.status}.`,
		);
	}

	const responseBody = parseJson(response.text, 'The model returned invalid JSON.');
	const assistant = readAssistantMessage(responseBody);
	const payload = parseJsonPayload(assistant.content, assistant.finishReason);
	const translatedBlocks = readTranslationBlocks(payload);
	validateAndCompleteTranslation(page.blocks, translatedBlocks);
	sortTranslationBlocks(page.blocks, translatedBlocks);
	return { blocks: translatedBlocks };
}

function serializePage(page: ParsedPage): {
	page: number;
	blocks: Array<{
		id: string;
		kind: BlockKind;
		segments: Array<{ id: string; text: string }>;
	}>;
} {
	return {
		page: page.pageNumber,
		blocks: page.blocks.map(({ id, kind, segments }) => ({
			id,
			kind,
			segments: segments.map(({ id: segmentId, text }) => ({
				id: segmentId,
				text,
			})),
		})),
	};
}

interface AssistantMessage {
	content: string;
	finishReason: string;
}

function readAssistantMessage(value: unknown): AssistantMessage {
	if (!isRecord(value) || !Array.isArray(value.choices)) {
		throw new Error('The API response does not contain choices.');
	}
	const firstChoice: unknown = value.choices[0];
	if (!isRecord(firstChoice) || !isRecord(firstChoice.message)) {
		throw new Error('The API response does not contain a message.');
	}
	if (typeof firstChoice.message.content !== 'string') {
		throw new Error('The API response does not contain text content.');
	}
	const finishReason = typeof firstChoice.finish_reason === 'string'
		? firstChoice.finish_reason
		: 'unknown';
	return { content: firstChoice.message.content, finishReason };
}

function readTranslationBlocks(value: unknown): TranslationBlock[] {
	if (!isRecord(value) || !Array.isArray(value.blocks)) {
		throw new Error('The translation response does not contain a blocks array.');
	}

	return value.blocks.map((block) => {
		if (
			!isRecord(block) ||
			!isStringArray(block.sourceBlockIds) ||
			block.sourceBlockIds.length === 0 ||
			typeof block.kind !== 'string' ||
			!isBlockKind(block.kind) ||
			!Array.isArray(block.segments)
		) {
			throw new Error('A translated block has an invalid shape.');
		}
		return {
			sourceBlockIds: block.sourceBlockIds,
			kind: block.kind,
			segments: block.segments.map(readTranslationSegment),
		};
	});
}

function readTranslationSegment(value: unknown): TranslationSegment {
	if (
		!isRecord(value) ||
		!isStringArray(value.sourceSegmentIds) ||
		value.sourceSegmentIds.length === 0 ||
		typeof value.translation !== 'string'
	) {
		throw new Error('A translated segment has an invalid shape.');
	}
	return {
		sourceSegmentIds: value.sourceSegmentIds,
		translation: repairJsonEscapedLatex(value.translation).trim(),
	};
}

function validateAndCompleteTranslation(
	sourceBlocks: SourceBlock[],
	translatedBlocks: TranslationBlock[],
): void {
	const expectedBlocks = new Map(sourceBlocks.map((block) => [block.id, block]));
	const expectedSegments = new Map(
		sourceBlocks.flatMap((block) =>
			block.segments.map((segment) => [segment.id, segment] as const),
		),
	);
	const receivedBlocks = new Set<string>();
	const receivedSegments = new Set<string>();

	for (const block of translatedBlocks) {
		const coveredBlocks = new Set(block.sourceBlockIds);
		for (const blockId of block.sourceBlockIds) {
			if (!expectedBlocks.has(blockId)) {
				throw new Error(`The model returned an unknown block id: ${blockId}.`);
			}
			if (receivedBlocks.has(blockId)) {
				throw new Error(`The model duplicated block id: ${blockId}.`);
			}
			receivedBlocks.add(blockId);
		}

		for (const segment of block.segments) {
			for (const segmentId of segment.sourceSegmentIds) {
				const sourceSegment = expectedSegments.get(segmentId);
				if (!sourceSegment || !coveredBlocks.has(sourceSegment.blockId)) {
					throw new Error(`The model misplaced or invented segment id: ${segmentId}.`);
				}
				if (receivedSegments.has(segmentId)) {
					throw new Error(`The model duplicated segment id: ${segmentId}.`);
				}
				receivedSegments.add(segmentId);
			}
			if (!segment.translation) {
				segment.translation = getSourceSegmentText(
					segment.sourceSegmentIds,
					expectedSegments,
				);
			}
		}
	}

	for (const sourceBlock of sourceBlocks) {
		let outputBlock = translatedBlocks.find((block) =>
			block.sourceBlockIds.includes(sourceBlock.id),
		);
		if (!outputBlock) {
			outputBlock = {
				sourceBlockIds: [sourceBlock.id],
				kind: sourceBlock.kind,
				segments: [],
			};
			translatedBlocks.push(outputBlock);
		}
		for (const segment of sourceBlock.segments) {
			if (!receivedSegments.has(segment.id)) {
				outputBlock.segments.push({
					sourceSegmentIds: [segment.id],
					translation: segment.text,
				});
				receivedSegments.add(segment.id);
			}
		}
	}
}

function sortTranslationBlocks(
	sourceBlocks: SourceBlock[],
	translatedBlocks: TranslationBlock[],
): void {
	const positions = new Map(sourceBlocks.map((block, index) => [block.id, index]));
	translatedBlocks.sort((left, right) => {
		const leftIndex = Math.min(
			...left.sourceBlockIds.map((id) => positions.get(id) ?? Number.MAX_SAFE_INTEGER),
		);
		const rightIndex = Math.min(
			...right.sourceBlockIds.map((id) => positions.get(id) ?? Number.MAX_SAFE_INTEGER),
		);
		return leftIndex - rightIndex;
	});
}

function getSourceSegmentText(
	segmentIds: string[],
	expectedSegments: Map<string, SourceSegment>,
): string {
	return segmentIds
		.map((id) => expectedSegments.get(id)?.text ?? '')
		.filter(Boolean)
		.join(' ');
}

function repairJsonEscapedLatex(value: string): string {
	let repaired = '';
	let inMath = false;

	for (let index = 0; index < value.length; index += 1) {
		const character = value[index] ?? '';
		const code = character.charCodeAt(0);
		if (character === '$') {
			const delimiterLength = value[index + 1] === '$' ? 2 : 1;
			repaired += delimiterLength === 2 ? '$$' : '$';
			inMath = !inMath;
			index += delimiterLength - 1;
			continue;
		}
		if (code === 27) {
			index = skipAnsiEscape(value, index);
			continue;
		}
		if (code >= 32) {
			repaired += character;
			continue;
		}

		const next = value[index + 1] ?? '';
		if (inMath && /[A-Za-z]/u.test(next)) {
			if (code === 8) {
				repaired += '\\b';
				continue;
			}
			if (code === 9) {
				repaired += '\\t';
				continue;
			}
			if (code === 10) {
				repaired += '\\n';
				continue;
			}
			if (code === 12) {
				repaired += '\\f';
				continue;
			}
			if (code === 13) {
				repaired += '\\r';
				continue;
			}
			if (code === 1) {
				repaired += '\\';
				continue;
			}
		}
		if (code === 9 || code === 10 || code === 13) {
			repaired += ' ';
		}
	}

	return repaired.replace(/\s+/gu, ' ');
}

function skipAnsiEscape(value: string, start: number): number {
	if (value[start + 1] !== '[') {
		return start;
	}
	let index = start + 2;
	while (index < value.length && !/[A-Za-z]/u.test(value[index] ?? '')) {
		index += 1;
	}
	return index;
}

function isBlockKind(value: string): value is BlockKind {
	return BLOCK_KINDS.has(value as BlockKind);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseJsonPayload(content: string, finishReason: string): unknown {
	const stripped = stripCodeFence(content);
	const objectStart = stripped.indexOf('{');
	const objectEnd = stripped.lastIndexOf('}');
	const candidates = [
		stripped,
		objectStart >= 0 && objectEnd > objectStart
			? stripped.slice(objectStart, objectEnd + 1)
			: '',
	];

	for (const candidate of candidates) {
		if (!candidate) {
			continue;
		}
		try {
			return JSON.parse(candidate) as unknown;
		} catch {
			// Try the next bounded candidate.
		}
	}

	throw new Error(
		`The translation is not valid JSON (finish: ${finishReason}, ${content.length} characters).`,
	);
}

function stripCodeFence(value: string): string {
	const trimmed = value.trim();
	if (!trimmed.startsWith('```')) {
		return trimmed;
	}
	return trimmed.replace(/^```(?:json)?\s*/u, '').replace(/\s*```$/u, '');
}

function parseJson(value: string, errorMessage: string): unknown {
	try {
		return JSON.parse(value) as unknown;
	} catch {
		throw new Error(errorMessage);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}
