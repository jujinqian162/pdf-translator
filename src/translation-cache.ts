import { App, normalizePath, TFile } from 'obsidian';
import { PaperSummary } from './assistant-client';
import { TranslationLanguage } from './settings';
import {
	BlockKind,
	TranslationBlock,
	TranslationDocument,
	TranslationIssue,
	TranslationSegment,
} from './types';

const CACHE_SCHEMA_VERSION = 2;
const BLOCK_KINDS = new Set<BlockKind>([
	'heading',
	'paragraph',
	'list-item',
	'display-math',
]);

interface CacheIdentity {
	path: string;
	size: number;
	mtime: number;
	targetLanguage: TranslationLanguage;
}

interface CacheData {
	version: number;
	pdf: CacheIdentity;
	pages: Record<string, TranslationDocument>;
	summary?: PaperSummary;
}

export class PdfTranslationCache {
	private writeQueue: Promise<void> = Promise.resolve();

	constructor(
		private readonly app: App,
		private readonly cacheDirectory: string,
		private readonly cachePath: string,
		private readonly data: CacheData,
	) {}

	getPage(pageNumber: number): TranslationDocument | null {
		return this.data.pages[String(pageNumber)] ?? null;
	}

	getSummary(): PaperSummary | null {
		return this.data.summary ?? null;
	}

	async setPage(pageNumber: number, translation: TranslationDocument): Promise<void> {
		this.data.pages[String(pageNumber)] = translation;
		await this.queueWrite();
	}

	async setSummary(summary: PaperSummary): Promise<void> {
		this.data.summary = summary;
		await this.queueWrite();
	}

	private queueWrite(): Promise<void> {
		this.writeQueue = this.writeQueue
			.catch(() => undefined)
			.then(async () => {
				await ensureDirectory(this.app, this.cacheDirectory);
				await this.app.vault.adapter.write(
					this.cachePath,
					JSON.stringify(this.data),
				);
			});
		return this.writeQueue;
	}
}

export class TranslationCacheStore {
	private readonly sessions = new Map<string, Promise<PdfTranslationCache>>();
	private readonly cacheDirectory: string;

	constructor(private readonly app: App, pluginDirectory: string) {
		this.cacheDirectory = normalizePath(`${pluginDirectory}/cache`);
	}

	open(file: TFile, targetLanguage: TranslationLanguage): Promise<PdfTranslationCache> {
		const identity = getIdentity(file, targetLanguage);
		const sessionKey = `${identity.path}\u0000${identity.size}\u0000${identity.mtime}\u0000${targetLanguage}`;
		const existing = this.sessions.get(sessionKey);
		if (existing) {
			return existing;
		}
		const session = this.load(identity);
		this.sessions.set(sessionKey, session);
		return session;
	}

	private async load(identity: CacheIdentity): Promise<PdfTranslationCache> {
		const cachePath = normalizePath(
			`${this.cacheDirectory}/${hashPath(`${identity.path}\u0000${identity.targetLanguage}`)}.json`,
		);
		const candidatePaths = [cachePath];
		if (identity.targetLanguage === 'Simplified Chinese') {
			candidatePaths.push(normalizePath(
				`${this.cacheDirectory}/${hashPath(identity.path)}.json`,
			));
		}
		let data = createEmptyCache(identity);
		for (const candidatePath of candidatePaths) {
			if (!(await this.app.vault.adapter.exists(candidatePath))) {
				continue;
			}
			try {
				const parsed = JSON.parse(
					await this.app.vault.adapter.read(candidatePath),
				) as unknown;
				if (isCacheData(parsed, identity)) {
					data = parsed;
					break;
				}
				const migrated = readLegacyCacheData(parsed, identity);
				if (migrated) {
					data = migrated;
					break;
				}
			} catch {
				// A damaged cache is treated as a miss and replaced after the next result.
			}
		}
		return new PdfTranslationCache(
			this.app,
			this.cacheDirectory,
			cachePath,
			data,
		);
	}
}

function getIdentity(
	file: TFile,
	targetLanguage: TranslationLanguage,
): CacheIdentity {
	return {
		path: file.path,
		size: file.stat.size,
		mtime: file.stat.mtime,
		targetLanguage,
	};
}

function createEmptyCache(identity: CacheIdentity): CacheData {
	return {
		version: CACHE_SCHEMA_VERSION,
		pdf: identity,
		pages: {},
	};
}

async function ensureDirectory(app: App, path: string): Promise<void> {
	if (await app.vault.adapter.exists(path)) {
		return;
	}
	try {
		await app.vault.adapter.mkdir(path);
	} catch (error) {
		if (!(await app.vault.adapter.exists(path))) {
			throw error;
		}
	}
}

function isCacheData(value: unknown, identity: CacheIdentity): value is CacheData {
	if (!isRecord(value) || value.version !== CACHE_SCHEMA_VERSION) {
		return false;
	}
	if (
		!isRecord(value.pdf) ||
		value.pdf.path !== identity.path ||
		value.pdf.size !== identity.size ||
		value.pdf.mtime !== identity.mtime ||
		value.pdf.targetLanguage !== identity.targetLanguage ||
		!isRecord(value.pages)
	) {
		return false;
	}
	if (!Object.values(value.pages).every(isTranslationDocument)) {
		return false;
	}
	return value.summary === undefined || isPaperSummary(value.summary);
}

function readLegacyCacheData(
	value: unknown,
	identity: CacheIdentity,
): CacheData | null {
	if (
		identity.targetLanguage !== 'Simplified Chinese' ||
		!isRecord(value) ||
		value.version !== 1 ||
		!isRecord(value.pdf) ||
		value.pdf.path !== identity.path ||
		value.pdf.size !== identity.size ||
		value.pdf.mtime !== identity.mtime ||
		!isRecord(value.pages)
	) {
		return null;
	}
	const pages: Record<string, TranslationDocument> = {};
	for (const [pageNumber, page] of Object.entries(value.pages)) {
		if (!isTranslationDocument(page)) {
			return null;
		}
		pages[pageNumber] = page;
	}
	if (value.summary !== undefined && !isPaperSummary(value.summary)) {
		return null;
	}
	return {
		version: CACHE_SCHEMA_VERSION,
		pdf: identity,
		pages,
		...(value.summary ? { summary: value.summary } : {}),
	};
}

function isTranslationDocument(value: unknown): value is TranslationDocument {
	return isRecord(value) && Array.isArray(value.blocks) &&
		value.blocks.every(isTranslationBlock) &&
		(value.issues === undefined ||
			(Array.isArray(value.issues) && value.issues.every(isTranslationIssue)));
}

function isTranslationIssue(value: unknown): value is TranslationIssue {
	return isRecord(value) &&
		(value.anchorBlockId === undefined || typeof value.anchorBlockId === 'string') &&
		typeof value.message === 'string' &&
		(value.rawTranslation === undefined || typeof value.rawTranslation === 'string');
}

function isTranslationBlock(value: unknown): value is TranslationBlock {
	return isRecord(value) &&
		isStringArray(value.sourceBlockIds) &&
		typeof value.kind === 'string' &&
		BLOCK_KINDS.has(value.kind as BlockKind) &&
		Array.isArray(value.segments) &&
		value.segments.every(isTranslationSegment);
}

function isTranslationSegment(value: unknown): value is TranslationSegment {
	return isRecord(value) &&
		isStringArray(value.sourceSegmentIds) &&
		typeof value.translation === 'string';
}

function isPaperSummary(value: unknown): value is PaperSummary {
	return isRecord(value) &&
		isStringArray(value.keyTerms) &&
		isStringArray(value.threeLineSummary) &&
		typeof value.summary === 'string';
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function hashPath(value: string): string {
	let first = 0x811c9dc5;
	let second = 0x9e3779b9;
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		first = Math.imul(first ^ code, 0x01000193);
		second = Math.imul(second ^ code, 0x85ebca6b);
	}
	return `${(first >>> 0).toString(16).padStart(8, '0')}${
		(second >>> 0).toString(16).padStart(8, '0')
	}`;
}
