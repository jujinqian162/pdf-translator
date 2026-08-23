import { ModelOutputError, requestModel } from './model-api';
import { RuntimeConfig } from './runtime-config';
import { readAssistantResponse } from './translation-client';

export interface PaperAssistantContext {
	title: string;
	abstract: string;
	documentText: string;
}

export interface PaperSummary {
	keyTerms: string[];
	threeLineSummary: string[];
	summary: string;
}

export interface ChatMessage {
	role: 'user' | 'assistant';
	content: string;
}

interface AssistantRequestOptions {
	requestWindow: Window;
	signal?: AbortSignal;
}

export async function generatePaperSummary(
	config: RuntimeConfig,
	context: PaperAssistantContext,
	options: AssistantRequestOptions,
): Promise<PaperSummary> {
	const response = await requestModel(
		options.requestWindow,
		getEndpoint(config),
		{
			method: 'POST',
			headers: getHeaders(config),
			body: JSON.stringify({
				model: config.modelId,
				stream: false,
				max_tokens: 4_096,
				response_format: { type: 'json_object' },
				messages: [
					{
						role: 'system',
						content: `Analyze the academic paper and respond in ${config.targetLanguage}. Return one JSON object with exactly these fields: keyTerms (an array of 5-8 concise translated terms, retaining established English technical names in parentheses when useful), threeLineSummary (an array of exactly 3 complete sentences), and summary (a coherent detailed summary). Do not include Markdown or commentary outside the JSON object.`,
					},
					{
						role: 'user',
						content: JSON.stringify(context),
					},
				],
			}),
			signal: options.signal,
		},
		'论文摘要',
	);
	return readPaperSummary(await readAssistantResponse(response, 'summary'));
}

export async function chatWithPaper(
	config: RuntimeConfig,
	context: PaperAssistantContext,
	summary: PaperSummary | null,
	history: ChatMessage[],
	options: AssistantRequestOptions & {
		onDelta: (content: string) => void;
	},
): Promise<string> {
	const response = await requestModel(
		options.requestWindow,
		getEndpoint(config),
		{
			method: 'POST',
			headers: getHeaders(config),
			body: JSON.stringify({
				model: config.modelId,
				stream: true,
				max_tokens: 8_192,
				messages: [
					{
						role: 'system',
						content: `Answer questions about the supplied academic paper in ${config.targetLanguage}. Base answers on the paper, distinguish the paper's claims from your own explanation, preserve formulas and established technical terms, and say clearly when the paper does not provide the requested information. Use plain text without Markdown formatting, but write every inline formula as valid LaTeX inside $...$ and every standalone formula as valid LaTeX inside $$...$$.`,
					},
					{
						role: 'user',
						content: `Paper context:\n${JSON.stringify(context)}\n\nGenerated summary:\n${JSON.stringify(summary)}`,
					},
					{
						role: 'assistant',
						content: 'I have read the supplied paper context and will answer in the requested language.',
					},
					...history,
				],
			}),
			signal: options.signal,
		},
		'论文问答',
	);
	return readAssistantResponse(response, 'chat', options.onDelta);
}

function getEndpoint(config: RuntimeConfig): string {
	return config.baseUrl.endsWith('/chat/completions')
		? config.baseUrl
		: `${config.baseUrl}/chat/completions`;
}

function getHeaders(config: RuntimeConfig): Record<string, string> {
	return {
		Authorization: `Bearer ${config.apiKey}`,
		'Content-Type': 'application/json',
	};
}

function readPaperSummary(content: string): PaperSummary {
	let value: unknown;
	try {
		value = JSON.parse(content) as unknown;
	} catch {
		const start = content.indexOf('{');
		const end = content.lastIndexOf('}');
		if (start < 0 || end <= start) {
			throw new ModelOutputError('summary');
		}
		try {
			value = JSON.parse(content.slice(start, end + 1)) as unknown;
		} catch {
			throw new ModelOutputError('summary');
		}
	}
	if (
		!isRecord(value) ||
		!isStringArray(value.keyTerms) ||
		!isStringArray(value.threeLineSummary) ||
		typeof value.summary !== 'string'
	) {
		throw new ModelOutputError('summary');
	}
	const keyTerms = value.keyTerms.map((term) => term.trim()).filter(Boolean).slice(0, 8);
	const threeLineSummary = value.threeLineSummary
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(0, 3);
	const summary = value.summary.trim();
	if (keyTerms.length === 0 || threeLineSummary.length !== 3 || !summary) {
		throw new ModelOutputError('summary');
	}
	return { keyTerms, threeLineSummary, summary };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === 'string');
}
