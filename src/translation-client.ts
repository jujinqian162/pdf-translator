import {
	ModelOutputError,
	requestModel,
	UserFacingError,
} from './model-api';
import { RuntimeConfig } from './runtime-config';
import {
	BlockKind,
	ParsedPage,
	SourceBlock,
	SourceSegment,
	TranslationBlock,
	TranslationDocument,
	TranslationIssue,
	TranslationSegment,
} from './types';

export interface PageTranslationContext {
	title: string;
	abstract: string;
	previousPageText: string;
}

export interface TranslationStreamOptions {
	requestWindow: Window;
	signal?: AbortSignal;
	onBlock?: (block: TranslationBlock, index: number) => Promise<void> | void;
}

function createSystemPrompt(targetLanguage: string): string {
	return `You are a professional academic paper translator and mathematical typesetter. Translate only the requested current page into ${targetLanguage}.

The user message contains document context, structured text extracted from the current PDF page, and a high-resolution image of that same page. The title, abstract, and previous-page text are context only: never include translations of them unless they also occur in a current-page segment.

The PDF image is the authoritative source for mathematics and layout. PDF-extracted text can split one visual equation across several blocks and can lose accents, bars, hats, subscripts, superscripts, delimiters, and special symbols. Inspect the image and reconstruct every expression faithfully instead of copying corrupted extraction characters.

You may merge adjacent source blocks and segments when the image shows that they form one visual paragraph or equation. A merged output block lists every covered sourceBlockId, and a merged output segment lists every covered sourceSegmentId. Every source block id and source segment id must occur exactly once in the response. Never merge unrelated prose.

Preserve variable names and mathematical meaning exactly. Use valid LaTeX inside $...$ for inline math and $$...$$ for display math. For a display equation, return the complete equation as one $$...$$ expression, including its equation number with \\tag{...} when visible. Preserve headings, paragraph boundaries, list items, citations, URLs, and proper nouns. For list-item blocks, omit the leading bullet because the interface renders it separately. Repair PDF line-wrap hyphenation.

The response uses JSON Lines so the interface can render each block immediately. Emit one complete JSON object for each visual block, in source order, followed by a newline. Do not wrap the objects in an array or outer object. Do not use Markdown fences or commentary. Each line must have this exact shape: {"sourceBlockIds":["p001-b001"],"kind":"paragraph","segments":[{"sourceSegmentIds":["p001-b001-s001"],"translation":"..."}]}.

Every LaTeX backslash MUST be escaped as two backslashes in the raw JSON. For example, beta must appear in raw JSON as "$\\\\beta$", not "$\\beta$". Never use JSON control escapes such as \\b, \\f, \\t, or \\r as LaTeX backslashes. Translation strings may contain plain text and LaTeX delimiters only; do not use Markdown headings, bullets, code fences, HTML, ANSI escapes, or commentary.`;
}

const BLOCK_KINDS = new Set<BlockKind>([
	'heading',
	'paragraph',
	'list-item',
	'display-math',
]);

export async function translatePage(
	config: RuntimeConfig,
	page: ParsedPage,
	context: PageTranslationContext,
	pageImageDataUrl: string,
	options: TranslationStreamOptions,
): Promise<TranslationDocument> {
	if (page.blocks.length === 0) {
		throw new Error(`第 ${page.pageNumber} 页没有可翻译的文本。`);
	}

	const endpoint = config.baseUrl.endsWith('/chat/completions')
		? config.baseUrl
		: `${config.baseUrl}/chat/completions`;
	const requestBody = {
		model: config.modelId,
		stream: true,
		max_tokens: 16_384,
		messages: [
			{ role: 'system', content: createSystemPrompt(config.targetLanguage) },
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
	};

	const response = await requestModel(
		options.requestWindow,
		endpoint,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${config.apiKey}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify(requestBody),
			signal: options.signal,
		},
		`第 ${page.pageNumber} 页翻译`,
	);

	const translatedBlocks = await readTranslationResponse(response, options.onBlock);
	const issues = validateAndCompleteTranslation(page.blocks, translatedBlocks);
	sortTranslationBlocks(page.blocks, translatedBlocks);
	return issues.length > 0
		? { blocks: translatedBlocks, issues }
		: { blocks: translatedBlocks };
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

async function readTranslationResponse(
	response: Response,
	onBlock: TranslationStreamOptions['onBlock'],
): Promise<TranslationBlock[]> {
	const contentType = response.headers.get('content-type') ?? '';
	if (!contentType.includes('text/event-stream')) {
		return readBufferedTranslation(await response.text(), onBlock);
	}
	if (!response.body) {
		throw new UserFacingError('翻译响应没有可读取的内容。请重试。', 'retry');
	}

	const scanner = new JsonObjectScanner();
	const blocks: TranslationBlock[] = [];
	await readEventStream(response.body, async (content) => {
		for (const value of scanner.push(content)) {
			for (const block of readStreamedBlocks(value)) {
				blocks.push(block);
				await onBlock?.(block, blocks.length - 1);
			}
		}
	});
	scanner.finish();
	if (blocks.length === 0) {
		throw new ModelOutputError('translation');
	}
	return blocks;
}

async function readBufferedTranslation(
	text: string,
	onBlock: TranslationStreamOptions['onBlock'],
): Promise<TranslationBlock[]> {
	const responseBody = parseJson(text, new ModelOutputError('translation'));
	const assistant = readAssistantMessage(responseBody, 'translation');
	const scanner = new JsonObjectScanner();
	const values = scanner.push(assistant.content);
	scanner.finish();
	const blocks = values.flatMap(readStreamedBlocks);
	if (blocks.length === 0) {
		throw new ModelOutputError('translation');
	}
	for (const [index, block] of blocks.entries()) {
		await onBlock?.(block, index);
	}
	return blocks;
}

export async function readAssistantResponse(
	response: Response,
	operation: 'summary' | 'chat',
	onDelta?: (content: string) => Promise<void> | void,
): Promise<string> {
	const contentType = response.headers.get('content-type') ?? '';
	if (!contentType.includes('text/event-stream')) {
		const assistant = readAssistantMessage(
			parseJson(await response.text(), new ModelOutputError(operation)),
			operation,
		);
		await onDelta?.(assistant.content);
		return assistant.content;
	}
	if (!response.body) {
		throw new UserFacingError('模型响应没有可读取的内容。请重试。', 'retry');
	}

	let content = '';
	await readEventStream(response.body, async (delta) => {
		content += delta;
		await onDelta?.(delta);
	});
	if (!content) {
		throw new ModelOutputError(operation);
	}
	return content;
}

async function readEventStream(
	stream: ReadableStream<Uint8Array>,
	onContent: (content: string) => Promise<void>,
): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = '';

	while (true) {
		const { done, value } = await reader.read();
		if (done) {
			buffer += decoder.decode();
			break;
		}
		buffer += decoder.decode(value, { stream: true });
		let boundary = findEventBoundary(buffer);
		while (boundary) {
			const event = buffer.slice(0, boundary.index);
			buffer = buffer.slice(boundary.index + boundary.length);
			await processServerEvent(event, onContent);
			boundary = findEventBoundary(buffer);
		}
	}
	if (buffer.trim()) {
		await processServerEvent(buffer, onContent);
	}
}

function findEventBoundary(value: string): { index: number; length: number } | null {
	const windowsIndex = value.indexOf('\r\n\r\n');
	const unixIndex = value.indexOf('\n\n');
	if (windowsIndex < 0 && unixIndex < 0) {
		return null;
	}
	if (windowsIndex >= 0 && (unixIndex < 0 || windowsIndex < unixIndex)) {
		return { index: windowsIndex, length: 4 };
	}
	return { index: unixIndex, length: 2 };
}

async function processServerEvent(
	event: string,
	onContent: (content: string) => Promise<void>,
): Promise<void> {
	const data = event
		.split(/\r?\n/u)
		.filter((line) => line.startsWith('data:'))
		.map((line) => line.slice(5).trimStart())
		.join('\n')
		.trim();
	if (!data || data === '[DONE]') {
		return;
	}

	const payload = parseJson(
		data,
		new UserFacingError('API 返回了无法解析的流式数据。请重试。', 'retry'),
	);
	if (isRecord(payload) && isRecord(payload.error)) {
		const message = typeof payload.error.message === 'string'
			? payload.error.message
			: 'The API stream returned an error.';
		throw new UserFacingError(message, 'retry');
	}
	if (!isRecord(payload) || !Array.isArray(payload.choices)) {
		return;
	}
	const choice: unknown = payload.choices[0];
	if (!isRecord(choice) || !isRecord(choice.delta)) {
		return;
	}
	if (typeof choice.delta.content === 'string' && choice.delta.content) {
		await onContent(choice.delta.content);
	}
}

class JsonObjectScanner {
	private current = '';
	private depth = 0;
	private inString = false;
	private escaped = false;

	push(chunk: string): unknown[] {
		const values: unknown[] = [];
		for (const character of chunk) {
			if (this.depth === 0) {
				if (character === '{') {
					this.current = character;
					this.depth = 1;
				}
				continue;
			}

			this.current += character;
			if (this.inString) {
				if (this.escaped) {
					this.escaped = false;
				} else if (character === '\\') {
					this.escaped = true;
				} else if (character === '"') {
					this.inString = false;
				}
				continue;
			}
			if (character === '"') {
				this.inString = true;
			} else if (character === '{') {
				this.depth += 1;
			} else if (character === '}') {
				this.depth -= 1;
				if (this.depth === 0) {
					values.push(parseStreamedJson(this.current));
					this.current = '';
				}
			}
		}
		return values;
	}

	finish(): void {
		if (this.depth !== 0 || this.inString) {
			throw new ModelOutputError('translation');
		}
	}
}

interface AssistantMessage {
	content: string;
	finishReason: string;
}

function readAssistantMessage(
	value: unknown,
	operation: 'translation' | 'summary' | 'chat',
): AssistantMessage {
	if (!isRecord(value) || !Array.isArray(value.choices)) {
		throw new ModelOutputError(operation);
	}
	const firstChoice: unknown = value.choices[0];
	if (!isRecord(firstChoice) || !isRecord(firstChoice.message)) {
		throw new ModelOutputError(operation);
	}
	if (typeof firstChoice.message.content !== 'string') {
		throw new ModelOutputError(operation);
	}
	const finishReason = typeof firstChoice.finish_reason === 'string'
		? firstChoice.finish_reason
		: 'unknown';
	return { content: firstChoice.message.content, finishReason };
}

function readStreamedBlocks(value: unknown): TranslationBlock[] {
	if (isRecord(value) && Array.isArray(value.blocks)) {
		return value.blocks.map(readTranslationBlock);
	}
	return [readTranslationBlock(value)];
}

function readTranslationBlock(value: unknown): TranslationBlock {
	if (
		!isRecord(value) ||
		!isStringArray(value.sourceBlockIds) ||
		value.sourceBlockIds.length === 0 ||
		typeof value.kind !== 'string' ||
		!isBlockKind(value.kind) ||
		!Array.isArray(value.segments)
	) {
		throw new ModelOutputError('translation');
	}
	return {
		sourceBlockIds: value.sourceBlockIds,
		kind: value.kind,
		segments: value.segments.map(readTranslationSegment),
	};
}

function readTranslationSegment(value: unknown): TranslationSegment {
	if (
		!isRecord(value) ||
		!isStringArray(value.sourceSegmentIds) ||
		value.sourceSegmentIds.length === 0 ||
		typeof value.translation !== 'string'
	) {
		throw new ModelOutputError('translation');
	}
	return {
		sourceSegmentIds: value.sourceSegmentIds,
		translation: repairJsonEscapedLatex(value.translation).trim(),
	};
}

function validateAndCompleteTranslation(
	sourceBlocks: SourceBlock[],
	translatedBlocks: TranslationBlock[],
): TranslationIssue[] {
	const expectedBlocks = new Map(sourceBlocks.map((block) => [block.id, block]));
	const expectedSegments = new Map(
		sourceBlocks.flatMap((block) =>
			block.segments.map((segment) => [segment.id, segment] as const),
		),
	);
	const receivedBlocks = new Set<string>();
	const receivedSegments = new Set<string>();
	const issues: TranslationIssue[] = [];
	const issueKeys = new Set<string>();
	const sanitizedBlocks: TranslationBlock[] = [];

	const addIssue = (
		anchorBlockId: string | undefined,
		message: string,
		rawTranslation?: string,
	): void => {
		const key = `${anchorBlockId ?? ''}\u0000${message}\u0000${rawTranslation ?? ''}`;
		if (issueKeys.has(key)) {
			return;
		}
		issueKeys.add(key);
		issues.push({
			...(anchorBlockId ? { anchorBlockId } : {}),
			message,
			...(rawTranslation ? { rawTranslation } : {}),
		});
	};

	for (const block of translatedBlocks) {
		const validBlockIds: string[] = [];
		const fallbackAnchor = findIssueAnchor(
			block.sourceBlockIds,
			expectedBlocks,
		);
		for (const blockId of block.sourceBlockIds) {
			const anchor = findIssueAnchor([blockId], expectedBlocks) ?? fallbackAnchor;
			if (!expectedBlocks.has(blockId)) {
				addIssue(
					anchor,
					`模型返回了无法识别的段落 ID：${blockId}。`,
				);
				continue;
			}
			if (receivedBlocks.has(blockId)) {
				addIssue(anchor, `模型重复返回了段落 ${blockId}。`);
				continue;
			}
			receivedBlocks.add(blockId);
			validBlockIds.push(blockId);
		}

		const coveredBlocks = new Set(validBlockIds);
		const validSegments: TranslationSegment[] = [];
		for (const segment of block.segments) {
			const validSegmentIds: string[] = [];
			for (const segmentId of segment.sourceSegmentIds) {
				const sourceSegment = expectedSegments.get(segmentId);
				const anchor = sourceSegment?.blockId ??
					findIssueAnchor([segmentId], expectedBlocks) ?? fallbackAnchor;
				if (!sourceSegment) {
					addIssue(
						anchor,
						`模型返回了无法识别的句子 ID：${segmentId}。`,
					);
					continue;
				}
				if (!coveredBlocks.has(sourceSegment.blockId)) {
					addIssue(
						anchor,
						`模型将句子 ${segmentId} 放在了错误的段落中。`,
					);
					continue;
				}
				if (receivedSegments.has(segmentId)) {
					addIssue(anchor, `模型重复返回了句子 ${segmentId}。`);
					continue;
				}
				receivedSegments.add(segmentId);
				validSegmentIds.push(segmentId);
			}

			if (validSegmentIds.length === 0) {
				if (segment.translation) {
					addIssue(
						fallbackAnchor,
						'这段模型输出无法可靠对应到原文。',
						segment.translation,
					);
				}
				continue;
			}
			const translation = segment.translation || getSourceSegmentText(
				validSegmentIds,
				expectedSegments,
			);
			if (!segment.translation) {
				addIssue(
					expectedSegments.get(validSegmentIds[0] ?? '')?.blockId,
					'模型返回了空译文，此处暂时显示原文。',
				);
			}
			validSegments.push({
				sourceSegmentIds: validSegmentIds,
				translation,
			});
		}

		if (validBlockIds.length > 0) {
			sanitizedBlocks.push({
				sourceBlockIds: validBlockIds,
				kind: block.kind,
				segments: validSegments,
			});
		}
	}

	translatedBlocks.splice(0, translatedBlocks.length, ...sanitizedBlocks);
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
		let missingTranslation = false;
		for (const segment of sourceBlock.segments) {
			if (!receivedSegments.has(segment.id)) {
				outputBlock.segments.push({
					sourceSegmentIds: [segment.id],
					translation: segment.text,
				});
				receivedSegments.add(segment.id);
				missingTranslation = true;
			}
		}
		if (missingTranslation) {
			addIssue(
				sourceBlock.id,
				'该段有内容未获得可靠译文，缺失位置暂时显示原文。',
			);
		}
	}
	return issues;
}

function findIssueAnchor(
	ids: string[],
	expectedBlocks: Map<string, SourceBlock>,
): string | undefined {
	for (const id of ids) {
		if (expectedBlocks.has(id)) {
			return id;
		}
		const match = /^(p\d+-b\d+)/u.exec(id);
		if (match?.[1] && expectedBlocks.has(match[1])) {
			return match[1];
		}
	}
	return undefined;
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

function parseStreamedJson(value: string): unknown {
	try {
		return JSON.parse(value) as unknown;
	} catch {
		try {
			return JSON.parse(escapeInvalidJsonStringContent(value)) as unknown;
		} catch {
			throw new ModelOutputError('translation');
		}
	}
}

function escapeInvalidJsonStringContent(value: string): string {
	let result = '';
	let inString = false;
	let escaped = false;

	for (let index = 0; index < value.length; index += 1) {
		const character = value[index] ?? '';
		if (!inString) {
			result += character;
			if (character === '"') {
				inString = true;
			}
			continue;
		}
		if (escaped) {
			result += character;
			escaped = false;
			continue;
		}
		if (character === '"') {
			result += character;
			inString = false;
			continue;
		}
		if (character === '\n' || character === '\r') {
			result += '\\n';
			continue;
		}
		if (character !== '\\') {
			result += character;
			continue;
		}

		const next = value[index + 1] ?? '';
		const validSimpleEscape = '"\\/bfnrt'.includes(next);
		const validUnicodeEscape = next === 'u' && /^[0-9A-Fa-f]{4}$/u.test(
			value.slice(index + 2, index + 6),
		);
		if (validSimpleEscape || validUnicodeEscape) {
			result += character;
			escaped = true;
		} else {
			result += '\\\\';
		}
	}
	return result;
}

function parseJson(value: string, error: Error | string): unknown {
	try {
		return JSON.parse(value) as unknown;
	} catch {
		throw typeof error === 'string' ? new Error(error) : error;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}
