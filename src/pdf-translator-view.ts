import {
	FileView,
	finishRenderMath,
	loadMathJax,
	Notice,
	PluginManifest,
	renderMath,
	setIcon,
	TFile,
	WorkspaceLeaf,
} from 'obsidian';
import {
	openPdf,
	parsePdf,
	PdfDocument,
	PdfLoadingTask,
	renderPdfPage,
} from './pdf-document';
import { loadRuntimeConfig } from './runtime-config';
import {
	PageTranslationContext,
	translatePage,
} from './translation-client';
import {
	BlockKind,
	ParsedPage,
	SourceSegment,
	TranslationDocument,
} from './types';

export const PDF_TRANSLATOR_VIEW_TYPE = 'pdf-translator-view';

type PageTranslationState = 'idle' | 'loading' | 'complete' | 'error';

interface TranslationPageElements {
	bodyEl: HTMLElement;
	button: HTMLButtonElement;
	canvas: HTMLCanvasElement;
	page: ParsedPage;
	pageEl: HTMLElement;
}

interface DocumentTranslationContext {
	title: string;
	abstract: string;
}

export class PdfTranslatorView extends FileView {
	private readonly manifest: PluginManifest;
	private pdfDocument: PdfDocument | null = null;
	private loadingTask: PdfLoadingTask | null = null;
	private pages: ParsedPage[] = [];
	private documentContext: DocumentTranslationContext = { title: '', abstract: '' };
	private translationPages = new Map<number, TranslationPageElements>();
	private pageStates = new Map<number, PageTranslationState>();
	private pageRequestGenerations = new Map<number, number>();
	private pageRenderPromises = new Map<number, Promise<void>>();
	private segmentElements = new Map<string, Set<HTMLElement>>();
	private activeSegmentIds = new Set<string>();
	private statusEl: HTMLElement | null = null;
	private scrollRoot: HTMLElement | null = null;
	private scrollWindow: Window | null = null;
	private scrollHandler: (() => void) | null = null;
	private scrollEndHandler: (() => void) | null = null;
	private visibilityTimer: number | null = null;
	private loadGeneration = 0;

	constructor(leaf: WorkspaceLeaf, manifest: PluginManifest) {
		super(leaf);
		this.manifest = manifest;
		this.navigation = true;
	}

	getViewType(): string {
		return PDF_TRANSLATOR_VIEW_TYPE;
	}

	getDisplayText(): string {
		return this.file ? `${this.file.basename} translation` : 'PDF translator';
	}

	getIcon(): string {
		return 'languages';
	}

	canAcceptExtension(extension: string): boolean {
		return extension.toLowerCase() === 'pdf';
	}

	async onLoadFile(file: TFile): Promise<void> {
		const generation = ++this.loadGeneration;
		await this.disposePdf();
		this.resetView(file);

		try {
			this.setStatus('Reading PDF...', 'working');
			const binary = await this.app.vault.readBinary(file);
			const { document, loadingTask } = await openPdf(binary);
			if (generation !== this.loadGeneration) {
				await document.destroy();
				return;
			}

			this.pdfDocument = document;
			this.loadingTask = loadingTask;
			this.setStatus(`Extracting ${document.numPages} pages...`, 'working');
			this.pages = await parsePdf(document);
			if (generation !== this.loadGeneration) {
				return;
			}

			this.documentContext = extractDocumentContext(this.pages);
			const documentEl = this.renderPageShells(this.pages);
			this.setStatus('Ready', 'complete');
			this.observeVisiblePages(documentEl, generation);
		} catch (error) {
			if (generation === this.loadGeneration) {
				this.renderFatalError(error);
			}
		}
	}

	async onUnloadFile(_file: TFile): Promise<void> {
		this.loadGeneration += 1;
		this.disconnectVisibilityTracking();
		await this.disposePdf();
		this.pages = [];
		this.translationPages.clear();
		this.pageStates.clear();
		this.pageRequestGenerations.clear();
		this.pageRenderPromises.clear();
		this.segmentElements.clear();
	}

	private resetView(file: TFile): void {
		this.disconnectVisibilityTracking();
		this.contentEl.empty();
		this.contentEl.addClass('pdf-translator-view');
		this.translationPages.clear();
		this.pageStates.clear();
		this.pageRequestGenerations.clear();
		this.pageRenderPromises.clear();
		this.segmentElements.clear();
		this.activeSegmentIds.clear();
		this.documentContext = { title: '', abstract: '' };

		const toolbar = this.contentEl.createDiv({ cls: 'pdf-translator-toolbar' });
		const identity = toolbar.createDiv({ cls: 'pdf-translator-identity' });
		identity.createDiv({ cls: 'pdf-translator-title', text: file.basename });
		this.statusEl = identity.createDiv({
			cls: 'pdf-translator-status',
			attr: { role: 'status', 'aria-live': 'polite' },
		});

		this.contentEl.createDiv({ cls: 'pdf-translator-document' });
	}

	private renderPageShells(pages: ParsedPage[]): HTMLElement {
		const documentEl = this.contentEl.querySelector<HTMLElement>(
			'.pdf-translator-document',
		);
		if (!documentEl) {
			throw new Error('The reader container is unavailable.');
		}

		for (const page of pages) {
			const pageEl = documentEl.createEl('section', {
				cls: 'pdf-translator-page',
				attr: {
					'aria-label': `Page ${page.pageNumber}`,
					'data-page-number': String(page.pageNumber),
				},
			});
			pageEl.style.setProperty('--pdf-page-aspect', String(page.width / page.height));

			const sourceColumn = pageEl.createDiv({
				cls: 'pdf-translator-column pdf-translator-source-column',
			});
			const sourceSurface = sourceColumn.createDiv({
				cls: 'pdf-translator-surface pdf-translator-source-surface',
			});
			const canvas = sourceSurface.createEl('canvas', {
				cls: 'pdf-translator-canvas',
				attr: { 'aria-label': `Original PDF page ${page.pageNumber}` },
			});
			const overlay = sourceSurface.createDiv({
				cls: 'pdf-translator-source-overlay',
				attr: { 'aria-hidden': 'true' },
			});
			this.renderSourceTargets(overlay, page.segments);

			const translationColumn = pageEl.createDiv({
				cls: 'pdf-translator-column pdf-translator-translation-column',
			});
			const translationSurface = translationColumn.createDiv({
				cls: 'pdf-translator-surface pdf-translator-translation-surface',
			});
			const button = this.createTranslationToolbar(
				translationSurface,
				page.pageNumber,
				pages.length,
			);
			const bodyEl = translationSurface.createDiv({
				cls: 'pdf-translator-translation-body is-pending',
				text: 'Waiting...',
				attr: { 'aria-busy': 'false' },
			});
			this.translationPages.set(page.pageNumber, {
				bodyEl,
				button,
				canvas,
				page,
				pageEl,
			});
			this.pageStates.set(page.pageNumber, 'idle');
		}

		return documentEl;
	}

	private createTranslationToolbar(
		column: HTMLElement,
		pageNumber: number,
		pageCount: number,
	): HTMLButtonElement {
		const toolbar = column.createDiv({ cls: 'pdf-translator-page-toolbar' });
		const mode = toolbar.createDiv({ cls: 'pdf-translator-page-mode' });
		mode.createSpan({ text: '自动' });
		mode.createSpan({ cls: 'pdf-translator-mode-badge', text: 'ON' });
		toolbar.createSpan({
			cls: 'pdf-translator-page-number',
			text: `${pageNumber} / ${pageCount}`,
		});
		const actions = toolbar.createDiv({ cls: 'pdf-translator-page-actions' });
		const button = actions.createEl('button', {
			cls: 'clickable-icon pdf-translator-action',
			attr: {
				type: 'button',
				'aria-label': `Translate page ${pageNumber} again`,
				'data-tooltip-position': 'bottom',
			},
		});
		setIcon(button, 'refresh-cw');
		button.addEventListener('click', () => {
			void this.startPageTranslation(pageNumber, true);
		});
		return button;
	}

	private observeVisiblePages(documentEl: HTMLElement, generation: number): void {
		const ownerWindow = documentEl.ownerDocument.defaultView;
		if (!ownerWindow) {
			throw new Error('The reader window is unavailable.');
		}

		this.scrollRoot = documentEl;
		this.scrollWindow = ownerWindow;
		this.scrollHandler = () => {
			this.scheduleVisiblePageScan(generation);
		};
		this.scrollEndHandler = () => {
			this.translateVisiblePages(generation);
		};
		documentEl.addEventListener('scroll', this.scrollHandler, { passive: true });
		documentEl.addEventListener('scrollend', this.scrollEndHandler);
		ownerWindow.addEventListener('resize', this.scrollHandler);
		this.translateVisiblePages(generation);
	}

	private scheduleVisiblePageScan(generation: number): void {
		const ownerWindow = this.scrollWindow;
		if (!ownerWindow) {
			return;
		}
		if (this.visibilityTimer !== null) {
			ownerWindow.clearTimeout(this.visibilityTimer);
		}
		this.visibilityTimer = ownerWindow.setTimeout(() => {
			this.visibilityTimer = null;
			this.translateVisiblePages(generation);
		}, 180);
	}

	private translateVisiblePages(generation: number): void {
		const root = this.scrollRoot;
		if (!root || generation !== this.loadGeneration) {
			return;
		}
		const rootRect = root.getBoundingClientRect();
		for (const [pageNumber, elements] of this.translationPages) {
			if (this.pageStates.get(pageNumber) !== 'idle') {
				continue;
			}
			const pageRect = elements.pageEl.getBoundingClientRect();
			const visibleHeight = Math.max(
				0,
				Math.min(rootRect.bottom, pageRect.bottom) -
					Math.max(rootRect.top, pageRect.top),
			);
			if (pageRect.height > 0 && visibleHeight / pageRect.height >= 0.35) {
				void this.startPageTranslation(pageNumber, false, generation);
			}
		}
	}

	private async startPageTranslation(
		pageNumber: number,
		retry: boolean,
		loadGeneration = this.loadGeneration,
	): Promise<void> {
		if (loadGeneration !== this.loadGeneration) {
			return;
		}
		const state = this.pageStates.get(pageNumber);
		if (state === 'loading' || (state === 'complete' && !retry)) {
			return;
		}
		const elements = this.translationPages.get(pageNumber);
		if (!elements) {
			return;
		}

		const requestGeneration = (this.pageRequestGenerations.get(pageNumber) ?? 0) + 1;
		this.pageRequestGenerations.set(pageNumber, requestGeneration);
		this.pageStates.set(pageNumber, 'loading');
		this.setPageLoading(elements, 'Rendering page...');
		this.setStatus(`Preparing page ${pageNumber}...`, 'working');

		try {
			await this.ensurePageRendered(pageNumber, loadGeneration);
			if (!this.isCurrentPageRequest(pageNumber, requestGeneration, loadGeneration)) {
				return;
			}

			this.setPageLoading(elements, `Translating page ${pageNumber}...`);
			this.setStatus(`Translating page ${pageNumber}...`, 'working');
			const config = await loadRuntimeConfig(this.app, this.manifest);
			const translations = await translatePage(
				config,
				elements.page,
				this.getPageContext(pageNumber),
				elements.canvas.toDataURL('image/png'),
			);
			if (!this.isCurrentPageRequest(pageNumber, requestGeneration, loadGeneration)) {
				return;
			}

			await this.renderPageTranslation(elements, translations);
			this.pageStates.set(pageNumber, 'complete');
			this.updateProgressStatus();
		} catch (error) {
			if (this.isCurrentPageRequest(pageNumber, requestGeneration, loadGeneration)) {
				this.pageStates.set(pageNumber, 'error');
				this.renderPageTranslationError(elements, error);
			}
		} finally {
			if (this.isCurrentPageRequest(pageNumber, requestGeneration, loadGeneration)) {
				elements.button.disabled = false;
				elements.button.removeClass('is-loading');
			}
		}
	}

	private async ensurePageRendered(
		pageNumber: number,
		loadGeneration: number,
	): Promise<void> {
		const existing = this.pageRenderPromises.get(pageNumber);
		if (existing) {
			await existing;
			return;
		}
		const elements = this.translationPages.get(pageNumber);
		const document = this.pdfDocument;
		if (!elements || !document) {
			throw new Error(`Page ${pageNumber} is unavailable.`);
		}

		const rendering = (async () => {
			const pdfPage = await document.getPage(pageNumber);
			try {
				if (loadGeneration !== this.loadGeneration) {
					return;
				}
				await renderPdfPage(pdfPage, elements.canvas);
			} finally {
				pdfPage.cleanup();
			}
		})();
		this.pageRenderPromises.set(pageNumber, rendering);
		try {
			await rendering;
		} catch (error) {
			this.pageRenderPromises.delete(pageNumber);
			throw error;
		}
	}

	private getPageContext(pageNumber: number): PageTranslationContext {
		const previousPage = this.pages[pageNumber - 2];
		return {
			title: this.documentContext.title,
			abstract: this.documentContext.abstract,
			previousPageText: previousPage ? getPageText(previousPage) : '',
		};
	}

	private isCurrentPageRequest(
		pageNumber: number,
		requestGeneration: number,
		loadGeneration: number,
	): boolean {
		return (
			loadGeneration === this.loadGeneration &&
			this.pageRequestGenerations.get(pageNumber) === requestGeneration
		);
	}

	private setPageLoading(elements: TranslationPageElements, text: string): void {
		elements.button.disabled = true;
		elements.button.addClass('is-loading');
		elements.bodyEl.empty();
		elements.bodyEl.addClass('is-loading');
		elements.bodyEl.removeClass('is-pending', 'is-error');
		elements.bodyEl.setAttribute('aria-busy', 'true');
		elements.bodyEl.setText(text);
		this.pruneDetachedSegmentElements();
	}

	private async renderPageTranslation(
		elements: TranslationPageElements,
		translations: TranslationDocument,
	): Promise<void> {
		await loadMathJax();
		const { bodyEl, page } = elements;
		bodyEl.empty();
		bodyEl.removeClass('is-loading', 'is-pending', 'is-error');
		bodyEl.setAttribute('aria-busy', 'false');

		const sourceSegments = new Map(
			page.segments.map((segment) => [segment.id, segment]),
		);
		for (const translatedBlock of translations.blocks) {
			const blockEl = this.createTranslationBlock(bodyEl, translatedBlock.kind);

			for (const segment of translatedBlock.segments) {
				const sourceText = segment.sourceSegmentIds
					.map((id) => sourceSegments.get(id)?.text ?? '')
					.filter(Boolean)
					.join(' ');
				const segmentEl = blockEl.createSpan({
					cls: 'pdf-translator-translation-segment',
					attr: {
						tabindex: '0',
						'aria-label': `Translation for ${sourceText}`,
					},
				});
				segmentEl.dataset.segmentId = segment.sourceSegmentIds[0] ?? '';
				this.renderRichTranslation(segmentEl, segment.translation);
				this.bindSegmentInteractions(
					segmentEl,
					segment.sourceSegmentIds,
					true,
				);
				for (const segmentId of segment.sourceSegmentIds) {
					this.registerSegmentElement(segmentId, segmentEl);
				}
				if (translatedBlock.kind !== 'display-math') {
					blockEl.appendText(' ');
				}
			}
		}

		await finishRenderMath();
	}

	private createTranslationBlock(
		container: HTMLElement,
		kind: BlockKind,
	): HTMLElement {
		switch (kind) {
			case 'heading':
				return container.createEl('h3', {
					cls: 'pdf-translator-translation-block is-heading',
				});
			case 'list-item': {
				const item = container.createDiv({
					cls: 'pdf-translator-translation-block is-list-item',
				});
				item.createSpan({ cls: 'pdf-translator-list-marker', text: '•' });
				return item.createSpan({ cls: 'pdf-translator-list-content' });
			}
			case 'display-math':
				return container.createDiv({
					cls: 'pdf-translator-translation-block is-display-math',
				});
			case 'paragraph':
				return container.createEl('p', {
					cls: 'pdf-translator-translation-block is-paragraph',
				});
		}
	}

	private renderRichTranslation(container: HTMLElement, value: string): void {
		for (const part of splitMathParts(value)) {
			if (part.kind === 'text') {
				const text = part.value.replace(/\$/gu, '');
				if (looksLikeLatexFragment(text)) {
					const latex = normalizeLatexFragment(text);
					if (this.appendMath(container, latex, false)) {
						continue;
					}
				}
				container.appendText(text);
				continue;
			}
			if (!this.appendMath(container, part.value, part.kind === 'display-math')) {
				container.appendText(part.value);
			}
		}
	}

	private appendMath(
		container: HTMLElement,
		latex: string,
		display: boolean,
	): boolean {
		try {
			const math = renderMath(latex, display);
			math.addClass(
				display
					? 'pdf-translator-math-display'
					: 'pdf-translator-math-inline',
			);
			container.appendChild(math);
			return true;
		} catch {
			return false;
		}
	}

	private renderSourceTargets(overlay: HTMLElement, segments: SourceSegment[]): void {
		for (const segment of segments) {
			for (const rect of segment.rects) {
				const hit = overlay.createDiv({ cls: 'pdf-translator-source-hit' });
				hit.dataset.segmentId = segment.id;
				hit.style.setProperty('--source-left', String(rect.left));
				hit.style.setProperty('--source-top', String(rect.top));
				hit.style.setProperty('--source-width', String(rect.width));
				hit.style.setProperty('--source-height', String(rect.height));
				this.bindSegmentInteraction(hit, segment.id, false);
				this.registerSegmentElement(segment.id, hit);
			}
		}
	}

	private bindSegmentInteraction(
		element: HTMLElement,
		segmentId: string,
		isTranslation: boolean,
	): void {
		this.bindSegmentInteractions(element, [segmentId], isTranslation);
	}

	private bindSegmentInteractions(
		element: HTMLElement,
		segmentIds: string[],
		isTranslation: boolean,
	): void {
		element.addEventListener('pointerenter', () => {
			this.setActiveSegments(segmentIds);
		});
		element.addEventListener('pointerleave', () => {
			if (segmentIds.some((id) => this.activeSegmentIds.has(id))) {
				this.setActiveSegments([]);
			}
		});
		element.addEventListener('focus', () => {
			this.setActiveSegments(segmentIds);
		});
		element.addEventListener('blur', () => {
			if (segmentIds.some((id) => this.activeSegmentIds.has(id))) {
				this.setActiveSegments([]);
			}
		});
		if (!isTranslation) {
			element.addEventListener('click', () => {
				const firstId = segmentIds[0];
				if (firstId) {
					void this.revealOrTranslate(firstId);
				}
			});
		}
	}

	private async revealOrTranslate(segmentId: string): Promise<void> {
		const pageNumber = readSegmentPageNumber(segmentId);
		if (pageNumber !== null && this.pageStates.get(pageNumber) !== 'complete') {
			await this.startPageTranslation(pageNumber, false);
		}
		this.revealTranslation(segmentId);
	}

	private registerSegmentElement(segmentId: string, element: HTMLElement): void {
		const elements = this.segmentElements.get(segmentId) ?? new Set<HTMLElement>();
		elements.add(element);
		this.segmentElements.set(segmentId, elements);
	}

	private setActiveSegments(segmentIds: string[]): void {
		const next = new Set(segmentIds);
		if (
			next.size === this.activeSegmentIds.size &&
			[...next].every((id) => this.activeSegmentIds.has(id))
		) {
			return;
		}
		for (const activeId of this.activeSegmentIds) {
			for (const element of this.segmentElements.get(activeId) ?? []) {
				element.removeClass('is-active');
			}
		}
		this.activeSegmentIds = next;
		for (const activeId of next) {
			for (const element of this.segmentElements.get(activeId) ?? []) {
				element.addClass('is-active');
			}
		}
	}

	private revealTranslation(segmentId: string): void {
		for (const element of this.segmentElements.get(segmentId) ?? []) {
			if (element.hasClass('pdf-translator-translation-segment')) {
				element.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
				element.focus({ preventScroll: true });
				return;
			}
		}
	}

	private pruneDetachedSegmentElements(): void {
		for (const [segmentId, elements] of this.segmentElements) {
			for (const element of elements) {
				if (!element.isConnected) {
					elements.delete(element);
				}
			}
			if (elements.size === 0) {
				this.segmentElements.delete(segmentId);
			}
		}
	}

	private updateProgressStatus(): void {
		const translated = [...this.pageStates.values()].filter(
			(state) => state === 'complete',
		).length;
		this.setStatus(`${translated} / ${this.pages.length} pages translated`, 'complete');
	}

	private setStatus(text: string, state: 'working' | 'complete' | 'error'): void {
		if (!this.statusEl) {
			return;
		}
		this.statusEl.setText(text);
		this.statusEl.dataset.state = state;
	}

	private renderPageTranslationError(
		elements: TranslationPageElements,
		error: unknown,
	): void {
		const message = getErrorMessage(error);
		this.setStatus(`Page ${elements.page.pageNumber}: ${message}`, 'error');
		elements.bodyEl.empty();
		elements.bodyEl.removeClass('is-loading', 'is-pending');
		elements.bodyEl.addClass('is-error');
		elements.bodyEl.setAttribute('aria-busy', 'false');
		elements.bodyEl.setText(message);
		new Notice(message);
	}

	private renderFatalError(error: unknown): void {
		const message = getErrorMessage(error);
		this.contentEl.empty();
		this.contentEl.addClass('pdf-translator-view');
		const state = this.contentEl.createDiv({ cls: 'pdf-translator-empty-state' });
		setIcon(state.createDiv({ cls: 'pdf-translator-empty-icon' }), 'file-warning');
		state.createEl('h2', { text: 'Unable to open PDF' });
		state.createEl('p', { text: message });
		new Notice(message);
	}

	private disconnectVisibilityTracking(): void {
		if (this.scrollRoot && this.scrollHandler) {
			this.scrollRoot.removeEventListener('scroll', this.scrollHandler);
		}
		if (this.scrollRoot && this.scrollEndHandler) {
			this.scrollRoot.removeEventListener('scrollend', this.scrollEndHandler);
		}
		if (this.scrollWindow && this.scrollHandler) {
			this.scrollWindow.removeEventListener('resize', this.scrollHandler);
		}
		if (this.scrollWindow && this.visibilityTimer !== null) {
			this.scrollWindow.clearTimeout(this.visibilityTimer);
		}
		this.scrollRoot = null;
		this.scrollWindow = null;
		this.scrollHandler = null;
		this.scrollEndHandler = null;
		this.visibilityTimer = null;
	}

	private async disposePdf(): Promise<void> {
		const document = this.pdfDocument;
		const loadingTask = this.loadingTask;
		this.pdfDocument = null;
		this.loadingTask = null;

		if (document) {
			await document.destroy();
		} else if (loadingTask) {
			await loadingTask.destroy();
		}
	}
}

function extractDocumentContext(pages: ParsedPage[]): DocumentTranslationContext {
	const firstPage = pages[0];
	if (!firstPage) {
		return { title: '', abstract: '' };
	}
	const abstractIndex = firstPage.blocks.findIndex((block) =>
		isNamedHeading(getBlockText(block), 'abstract'),
	);
	const titleBlocks = firstPage.blocks.slice(0, abstractIndex >= 0 ? abstractIndex : 5);
	const title = titleBlocks
		.filter((block) => block.kind === 'heading')
		.map(getBlockText)
		.filter((text) => !/published|conference paper/iu.test(text))
		.join(' ');

	if (abstractIndex < 0) {
		return { title, abstract: '' };
	}
	const abstractBlocks = [];
	for (const block of firstPage.blocks.slice(abstractIndex + 1)) {
		if (block.kind === 'heading') {
			break;
		}
		abstractBlocks.push(getBlockText(block));
	}
	return { title, abstract: abstractBlocks.join('\n\n') };
}

function getPageText(page: ParsedPage): string {
	return page.blocks.map(getBlockText).join('\n\n');
}

function getBlockText(block: ParsedPage['blocks'][number]): string {
	return block.segments.map(({ text }) => text).join(' ');
}

function isNamedHeading(text: string, heading: string): boolean {
	return text.replace(/[^\p{L}]/gu, '').toLowerCase() === heading;
}

function readSegmentPageNumber(segmentId: string): number | null {
	const match = /^p(\d{3})-/u.exec(segmentId);
	if (!match?.[1]) {
		return null;
	}
	return Number.parseInt(match[1], 10);
}

function looksLikeLatexFragment(value: string): boolean {
	return (
		value.length < 200 &&
		/\\[A-Za-z]+/u.test(value) &&
		!/\p{Script=Han}/u.test(value)
	);
}

function normalizeLatexFragment(value: string): string {
	let normalized = value.trim();
	if (normalized.includes('\\right') && !normalized.includes('\\left')) {
		normalized = normalized.replace(/\\right\s*/gu, '');
	}
	if (normalized.includes('\\left') && !normalized.includes('\\right')) {
		normalized = normalized.replace(/\\left\s*/gu, '');
	}
	return normalized;
}

interface MathPart {
	kind: 'text' | 'inline-math' | 'display-math';
	value: string;
}

function splitMathParts(value: string): MathPart[] {
	const parts: MathPart[] = [];
	let textStart = 0;
	let index = 0;

	while (index < value.length) {
		const character = value[index] ?? '';
		let opening = '';
		let closing = '';
		let kind: MathPart['kind'] = 'inline-math';

		if (character === '$' && !isEscaped(value, index)) {
			const display = value[index + 1] === '$';
			opening = display ? '$$' : '$';
			closing = opening;
			kind = display ? 'display-math' : 'inline-math';
		} else if (character === '\\' && value[index + 1] === '[') {
			opening = '\\[';
			closing = '\\]';
			kind = 'display-math';
		} else if (character === '\\' && value[index + 1] === '(') {
			opening = '\\(';
			closing = '\\)';
		} else {
			index += 1;
			continue;
		}

		const contentStart = index + opening.length;
		const closeIndex = findClosingDelimiter(value, closing, contentStart);
		if (closeIndex < 0) {
			index += opening.length;
			continue;
		}
		if (index > textStart) {
			parts.push({ kind: 'text', value: value.slice(textStart, index) });
		}
		parts.push({
			kind,
			value: value.slice(contentStart, closeIndex).trim(),
		});
		index = closeIndex + closing.length;
		textStart = index;
	}

	if (textStart < value.length) {
		parts.push({ kind: 'text', value: value.slice(textStart) });
	}
	return parts.length > 0 ? parts : [{ kind: 'text', value }];
}

function findClosingDelimiter(
	value: string,
	delimiter: string,
	start: number,
): number {
	let index = value.indexOf(delimiter, start);
	while (index >= 0) {
		if (!isEscaped(value, index)) {
			return index;
		}
		index = value.indexOf(delimiter, index + delimiter.length);
	}
	return -1;
}

function isEscaped(value: string, index: number): boolean {
	let slashCount = 0;
	for (let cursor = index - 1; cursor >= 0 && value[cursor] === '\\'; cursor -= 1) {
		slashCount += 1;
	}
	return slashCount % 2 === 1;
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : 'An unexpected error occurred.';
}
