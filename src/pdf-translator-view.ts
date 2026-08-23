import {
	FileView,
	finishRenderMath,
	loadMathJax,
	Notice,
	renderMath,
	setIcon,
	TFile,
	WorkspaceLeaf,
} from 'obsidian';
import {
	ChatMessage,
	chatWithPaper,
	generatePaperSummary,
	PaperAssistantContext,
	PaperSummary,
} from './assistant-client';
import {
	openPdf,
	parsePdf,
	PdfDocument,
	PdfLoadingTask,
	renderPdfPage,
} from './pdf-document';
import { UserFacingError } from './model-api';
import {
	ModelPurpose,
	RuntimeConfig,
} from './runtime-config';
import {
	ConfiguredModel,
	TranslationLanguage,
} from './settings';
import { PdfTranslationCache } from './translation-cache';
import {
	PageTranslationContext,
	translatePage,
} from './translation-client';
import {
	BlockKind,
	ParsedPage,
	SourceSegment,
	TranslationBlock,
	TranslationDocument,
	TranslationIssue,
} from './types';

export const PDF_TRANSLATOR_VIEW_TYPE = 'pdf-translator-view';

const MIN_ZOOM = 0.6;
const MAX_ZOOM = 3;
const MIN_OUTLINE_WIDTH = 180;
const MAX_OUTLINE_WIDTH = 520;
const MIN_ASSISTANT_WIDTH = 260;
const MAX_ASSISTANT_WIDTH = 680;
const MIN_DOCUMENT_WIDTH = 640;

type PageTranslationState =
	'idle' | 'cached' | 'loading' | 'complete' | 'partial' | 'error';

interface TranslationPageElements {
	bodyEl: HTMLElement;
	button: HTMLButtonElement;
	canvas: HTMLCanvasElement;
	page: ParsedPage;
	pageEl: HTMLElement;
	sourceSurface: HTMLElement;
	translationColumn: HTMLElement;
}

interface DocumentTranslationContext {
	title: string;
	abstract: string;
}

export class PdfTranslatorView extends FileView {
	private readonly getRuntimeConfig: (purpose: ModelPurpose) => RuntimeConfig;
	private readonly getModels: () => ConfiguredModel[];
	private readonly getSelectedModelId: (purpose: ModelPurpose) => string;
	private readonly setSelectedModel: (
		purpose: ModelPurpose,
		modelId: string,
	) => Promise<void>;
	private readonly getTranslationLanguage: () => TranslationLanguage;
	private readonly getTranslationFontSize: () => number;
	private readonly openTranslationCache: (
		file: TFile,
		language: TranslationLanguage,
	) => Promise<PdfTranslationCache>;
	private translationCache: PdfTranslationCache | null = null;
	private pdfDocument: PdfDocument | null = null;
	private loadingTask: PdfLoadingTask | null = null;
	private pages: ParsedPage[] = [];
	private documentContext: DocumentTranslationContext = { title: '', abstract: '' };
	private translationPages = new Map<number, TranslationPageElements>();
	private pageStates = new Map<number, PageTranslationState>();
	private pageRequestGenerations = new Map<number, number>();
	private pageRenderPromises = new Map<number, Promise<void>>();
	private renderedCanvasWidths = new Map<number, number>();
	private pageAbortControllers = new Map<number, AbortController>();
	private segmentElements = new Map<string, Set<HTMLElement>>();
	private outlineItems = new Map<number, HTMLElement[]>();
	private activeSegmentIds = new Set<string>();
	private zoomLabelEl: HTMLElement | null = null;
	private scrollRoot: HTMLElement | null = null;
	private scrollWindow: Window | null = null;
	private scrollHandler: (() => void) | null = null;
	private scrollEndHandler: (() => void) | null = null;
	private wheelHandler: ((event: WheelEvent) => void) | null = null;
	private visibilityTimer: number | null = null;
	private assistantAbortController: AbortController | null = null;
	private chatAbortController: AbortController | null = null;
	private assistantSummary: PaperSummary | null = null;
	private chatHistory: ChatMessage[] = [];
	private assistantGeneration = 0;
	private assistantTermsEl: HTMLElement | null = null;
	private assistantThreeLineEl: HTMLElement | null = null;
	private assistantSummaryEl: HTMLElement | null = null;
	private conversationEl: HTMLElement | null = null;
	private chatInputEl: HTMLTextAreaElement | null = null;
	private chatSendEl: HTMLButtonElement | null = null;
	private autoTranslateEnabled = false;
	private autoToggleButtons = new Set<HTMLButtonElement>();
	private translationModelSelects = new Set<HTMLSelectElement>();
	private assistantModelSelect: HTMLSelectElement | null = null;
	private translationDockToggleButton: HTMLButtonElement | null = null;
	private translationDockEl: HTMLElement | null = null;
	private activePageNumber = 0;
	private dockedPageNumber = 0;
	private translationDocked = false;
	private outlineWidth = 236;
	private assistantWidth = 320;
	private panelResizeCleanup: (() => void) | null = null;
	private leafContentEl: HTMLElement | null = null;
	private loadGeneration = 0;
	private zoom = 1;
	private outlineCollapsed = false;
	private assistantCollapsed = false;
	private activeTranslationLanguage: TranslationLanguage | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		getRuntimeConfig: (purpose: ModelPurpose) => RuntimeConfig,
		getModels: () => ConfiguredModel[],
		getSelectedModelId: (purpose: ModelPurpose) => string,
		setSelectedModel: (
			purpose: ModelPurpose,
			modelId: string,
		) => Promise<void>,
		getTranslationLanguage: () => TranslationLanguage,
		getTranslationFontSize: () => number,
		openTranslationCache: (
			file: TFile,
			language: TranslationLanguage,
		) => Promise<PdfTranslationCache>,
	) {
		super(leaf);
		this.getRuntimeConfig = getRuntimeConfig;
		this.getModels = getModels;
		this.getSelectedModelId = getSelectedModelId;
		this.setSelectedModel = setSelectedModel;
		this.getTranslationLanguage = getTranslationLanguage;
		this.getTranslationFontSize = getTranslationFontSize;
		this.openTranslationCache = openTranslationCache;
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
		const targetLanguage = this.getTranslationLanguage();
		this.activeTranslationLanguage = targetLanguage;
		await this.disposePdf();
		this.resetView(file);
		const cachePromise = this.openTranslationCache(file, targetLanguage).catch((error: unknown) => {
			new Notice(`Translation cache unavailable: ${getErrorMessage(error)}`);
			return null;
		});

		try {
			const binary = await this.app.vault.readBinary(file);
			const { document, loadingTask } = await openPdf(binary);
			if (generation !== this.loadGeneration) {
				await document.destroy();
				return;
			}

			this.pdfDocument = document;
			this.loadingTask = loadingTask;
			this.pages = await parsePdf(document);
			if (generation !== this.loadGeneration) {
				return;
			}

			this.documentContext = extractDocumentContext(this.pages);
			this.translationCache = await cachePromise;
			if (generation !== this.loadGeneration) {
				return;
			}
			this.assistantSummary = this.translationCache?.getSummary() ?? null;
			this.renderOutline(this.pages);
			this.renderAssistantPanel();
			if (this.assistantSummary) {
				this.renderAssistantSummary(this.assistantSummary);
			} else {
				this.renderAssistantIdle();
			}
			const documentEl = this.renderPageShells(this.pages);
			this.observeVisiblePages(documentEl, generation);
			if (this.autoTranslateEnabled && !this.assistantSummary) {
				void this.loadAssistantSummary(generation);
			}
		} catch (error) {
			if (generation === this.loadGeneration) {
				this.renderFatalError(error);
			}
		}
	}

	async onUnloadFile(_file: TFile): Promise<void> {
		this.loadGeneration += 1;
		this.assistantGeneration += 1;
		this.panelResizeCleanup?.();
		this.panelResizeCleanup = null;
		this.leafContentEl?.removeClass('pdf-translator-leaf-content');
		this.leafContentEl = null;
		this.disconnectVisibilityTracking();
		this.abortPageRequests();
		this.abortAssistantRequests();
		await this.disposePdf();
		this.pages = [];
		this.translationCache = null;
		this.translationPages.clear();
		this.pageStates.clear();
		this.pageRequestGenerations.clear();
		this.pageRenderPromises.clear();
		this.renderedCanvasWidths.clear();
		this.segmentElements.clear();
		this.outlineItems.clear();
		this.autoToggleButtons.clear();
		this.translationModelSelects.clear();
		this.assistantModelSelect = null;
		this.translationDockToggleButton = null;
		this.translationDockEl = null;
		this.activePageNumber = 0;
		this.dockedPageNumber = 0;
		this.activeTranslationLanguage = null;
	}

	protected async onClose(): Promise<void> {
		this.panelResizeCleanup?.();
		this.panelResizeCleanup = null;
		this.leafContentEl?.removeClass('pdf-translator-leaf-content');
		this.leafContentEl = null;
		await super.onClose();
	}

	applySettings(): void {
		const fontSize = this.getTranslationFontSize();
		this.contentEl.style.setProperty(
			'--pdf-translator-translation-font-size',
			`${fontSize}px`,
		);
		this.updateModelSelectors();
		const targetLanguage = this.getTranslationLanguage();
		if (
			this.file &&
			this.activeTranslationLanguage &&
			targetLanguage !== this.activeTranslationLanguage
		) {
			this.activeTranslationLanguage = targetLanguage;
			void this.onLoadFile(this.file);
		}
	}

	private resetView(file: TFile): void {
		this.disconnectVisibilityTracking();
		this.abortPageRequests();
		this.abortAssistantRequests();
		this.panelResizeCleanup?.();
		this.panelResizeCleanup = null;
		this.leafContentEl?.removeClass('pdf-translator-leaf-content');
		this.leafContentEl = this.contentEl.parentElement;
		this.leafContentEl?.addClass('pdf-translator-leaf-content');
		this.contentEl.empty();
		this.contentEl.addClass('pdf-translator-view');
		this.applySettings();
		this.contentEl.toggleClass('is-outline-collapsed', this.outlineCollapsed);
		this.contentEl.toggleClass('is-assistant-collapsed', this.assistantCollapsed);
		this.contentEl.toggleClass('is-translation-docked', this.translationDocked);
		this.applyPanelWidths();
		this.translationCache = null;
		this.translationPages.clear();
		this.pageStates.clear();
		this.pageRequestGenerations.clear();
		this.pageRenderPromises.clear();
		this.renderedCanvasWidths.clear();
		this.segmentElements.clear();
		this.outlineItems.clear();
		this.activeSegmentIds.clear();
		this.autoToggleButtons.clear();
		this.translationModelSelects.clear();
		this.assistantModelSelect = null;
		this.translationDockToggleButton = null;
		this.translationDockEl = null;
		this.activePageNumber = 0;
		this.dockedPageNumber = 0;
		this.assistantSummary = null;
		this.chatHistory = [];
		this.assistantTermsEl = null;
		this.assistantThreeLineEl = null;
		this.assistantSummaryEl = null;
		this.conversationEl = null;
		this.chatInputEl = null;
		this.chatSendEl = null;
		this.documentContext = { title: '', abstract: '' };

		const toolbar = this.contentEl.createDiv({ cls: 'pdf-translator-toolbar' });
		const leftTools = toolbar.createDiv({ cls: 'pdf-translator-toolbar-group' });
		this.createToolbarButton(leftTools, 'panel-left', 'Toggle outline', () => {
			this.outlineCollapsed = !this.outlineCollapsed;
			this.contentEl.toggleClass('is-outline-collapsed', this.outlineCollapsed);
		});
		const identity = leftTools.createDiv({ cls: 'pdf-translator-identity' });
		identity.createDiv({ cls: 'pdf-translator-title', text: file.basename });

		const zoomTools = toolbar.createDiv({ cls: 'pdf-translator-zoom-tools' });
		this.createToolbarButton(zoomTools, 'minus', 'Zoom out', () => {
			this.setZoom(this.zoom - 0.1);
		});
		this.zoomLabelEl = zoomTools.createSpan({
			cls: 'pdf-translator-zoom-label',
			text: '100%',
		});
		this.createToolbarButton(zoomTools, 'plus', 'Zoom in', () => {
			this.setZoom(this.zoom + 0.1);
		});
		this.createToolbarButton(zoomTools, 'scan', 'Reset zoom', () => {
			this.setZoom(1);
		});

		const rightTools = toolbar.createDiv({ cls: 'pdf-translator-toolbar-group' });
		this.translationDockToggleButton = this.createToolbarButton(
			rightTools,
			'columns-3',
			'Dock translation panel',
			() => {
				this.setTranslationDocked(!this.translationDocked);
			},
		);
		this.updateTranslationDockButton();
		this.createToolbarButton(rightTools, 'panel-right', 'Toggle AI assistant', () => {
			this.assistantCollapsed = !this.assistantCollapsed;
			this.contentEl.toggleClass('is-assistant-collapsed', this.assistantCollapsed);
		});

		const workspace = this.contentEl.createDiv({ cls: 'pdf-translator-workspace' });
		workspace.createEl('aside', {
			cls: 'pdf-translator-side-panel pdf-translator-outline-panel',
			attr: { 'aria-label': 'Document outline' },
		});
		this.createPanelResizeHandle(workspace, 'outline');
		workspace.createDiv({ cls: 'pdf-translator-document' });
		this.translationDockEl = workspace.createEl('aside', {
			cls: 'pdf-translator-side-panel pdf-translator-translation-panel',
			attr: { 'aria-label': 'Translation panel' },
		});
		this.createPanelResizeHandle(workspace, 'assistant');
		workspace.createEl('aside', {
			cls: 'pdf-translator-side-panel pdf-translator-assistant-panel',
			attr: { 'aria-label': 'AI summary and chat' },
		});
	}

	private createToolbarButton(
		container: HTMLElement,
		icon: string,
		label: string,
		onClick: () => void,
	): HTMLButtonElement {
		const button = container.createEl('button', {
			cls: 'clickable-icon pdf-translator-toolbar-button',
			attr: {
				type: 'button',
				'aria-label': label,
				'data-tooltip-position': 'bottom',
			},
		});
		setIcon(button, icon);
		button.addEventListener('click', onClick);
		return button;
	}

	private setTranslationDocked(docked: boolean, scheduleScan = true): void {
		if (docked === this.translationDocked) {
			return;
		}
		const root = this.scrollRoot;
		const anchor = this.translationPages.get(this.activePageNumber)?.pageEl ?? null;
		const oldRootRect = root?.getBoundingClientRect() ?? null;
		const oldAnchorRect = anchor?.getBoundingClientRect() ?? null;
		const anchorX = oldRootRect ? oldRootRect.left + oldRootRect.width / 2 : 0;
		const anchorY = oldRootRect ? oldRootRect.top + oldRootRect.height / 2 : 0;
		const relativeX = oldAnchorRect
			? Math.min(1, Math.max(0, (anchorX - oldAnchorRect.left) / oldAnchorRect.width))
			: 0.5;
		const relativeY = oldAnchorRect
			? Math.min(1, Math.max(0, (anchorY - oldAnchorRect.top) / oldAnchorRect.height))
			: 0.5;

		this.contentEl.addClass('is-switching-translation-layout');
		if (!docked) {
			this.restoreDockedTranslationColumn();
		}
		this.translationDocked = docked;
		this.contentEl.toggleClass('is-translation-docked', docked);
		this.updateTranslationDockButton();
		if (docked) {
			this.updateDockedTranslationPage(this.activePageNumber || 1);
		}
		if (root && anchor && oldAnchorRect) {
			const newRootRect = root.getBoundingClientRect();
			const newAnchorRect = anchor.getBoundingClientRect();
			const targetX = newRootRect.left + newRootRect.width / 2;
			const targetY = newRootRect.top + newRootRect.height / 2;
			root.scrollLeft += newAnchorRect.left + newAnchorRect.width * relativeX - targetX;
			root.scrollTop += newAnchorRect.top + newAnchorRect.height * relativeY - targetY;
		}
		this.contentEl.removeClass('is-switching-translation-layout');
		if (scheduleScan) {
			this.scheduleVisiblePageScan(this.loadGeneration);
		}
	}

	private updateTranslationDockButton(): void {
		const button = this.translationDockToggleButton;
		if (!button) {
			return;
		}
		button.setAttribute('aria-pressed', String(this.translationDocked));
		button.setAttribute(
			'aria-label',
			this.translationDocked ? 'Return translation beside PDF' : 'Dock translation panel',
		);
		button.toggleClass('is-active', this.translationDocked);
	}

	private updateDockedTranslationPage(pageNumber: number): void {
		const dock = this.translationDockEl;
		const next = this.translationPages.get(pageNumber);
		if (!this.translationDocked || !dock || !next) {
			return;
		}
		if (
			this.dockedPageNumber === pageNumber &&
			next.translationColumn.parentElement === dock
		) {
			return;
		}
		this.restoreDockedTranslationColumn();
		dock.appendChild(next.translationColumn);
		dock.setAttribute('aria-label', `Translation for page ${pageNumber}`);
		this.dockedPageNumber = pageNumber;
	}

	private restoreDockedTranslationColumn(): void {
		if (this.dockedPageNumber === 0) {
			return;
		}
		const current = this.translationPages.get(this.dockedPageNumber);
		if (current && current.translationColumn.parentElement !== current.pageEl) {
			current.pageEl.appendChild(current.translationColumn);
		}
		this.dockedPageNumber = 0;
	}

	private createPanelResizeHandle(
		workspace: HTMLElement,
		side: 'outline' | 'assistant',
	): void {
		const label = side === 'outline'
			? 'Resize outline panel'
			: 'Resize AI assistant panel';
		const handle = workspace.createDiv({
			cls: `pdf-translator-resize-handle is-${side}`,
			attr: {
				role: 'separator',
				tabindex: '0',
				'aria-label': label,
				'aria-orientation': 'vertical',
				'data-tooltip-position': 'top',
			},
		});
		handle.addEventListener('pointerdown', (event) => {
			this.startPanelResize(event, workspace, handle, side);
		});
		handle.addEventListener('keydown', (event) => {
			if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
				return;
			}
			event.preventDefault();
			const boundaryDelta = event.key === 'ArrowRight' ? 12 : -12;
			const widthDelta = side === 'outline' ? boundaryDelta : -boundaryDelta;
			const current = side === 'outline' ? this.outlineWidth : this.assistantWidth;
			this.setPanelWidth(side, current + widthDelta, workspace.clientWidth);
			this.updateResizeHandleValue(handle, side);
		});
		this.updateResizeHandleValue(handle, side);
	}

	private startPanelResize(
		event: PointerEvent,
		workspace: HTMLElement,
		handle: HTMLElement,
		side: 'outline' | 'assistant',
	): void {
		if (event.button !== 0) {
			return;
		}
		event.preventDefault();
		this.panelResizeCleanup?.();
		const ownerWindow = workspace.ownerDocument.defaultView;
		if (!ownerWindow) {
			return;
		}
		const startX = event.clientX;
		const startWidth = side === 'outline' ? this.outlineWidth : this.assistantWidth;
		this.contentEl.addClass('is-resizing-panels');

		const onPointerMove = (moveEvent: PointerEvent): void => {
			const boundaryDelta = moveEvent.clientX - startX;
			const widthDelta = side === 'outline' ? boundaryDelta : -boundaryDelta;
			this.setPanelWidth(side, startWidth + widthDelta, workspace.clientWidth);
			this.updateResizeHandleValue(handle, side);
		};
		const cleanup = (): void => {
			ownerWindow.removeEventListener('pointermove', onPointerMove);
			ownerWindow.removeEventListener('pointerup', cleanup);
			ownerWindow.removeEventListener('pointercancel', cleanup);
			this.contentEl.removeClass('is-resizing-panels');
			if (this.panelResizeCleanup === cleanup) {
				this.panelResizeCleanup = null;
			}
			this.scheduleVisiblePageScan(this.loadGeneration);
		};
		ownerWindow.addEventListener('pointermove', onPointerMove);
		ownerWindow.addEventListener('pointerup', cleanup);
		ownerWindow.addEventListener('pointercancel', cleanup);
		this.panelResizeCleanup = cleanup;
	}

	private setPanelWidth(
		side: 'outline' | 'assistant',
		value: number,
		workspaceWidth: number,
	): void {
		const otherWidth = side === 'outline'
			? (this.assistantCollapsed ? 0 : this.assistantWidth)
			: (this.outlineCollapsed ? 0 : this.outlineWidth);
		const translationWidth = this.translationDocked ? 400 : 0;
		const available = workspaceWidth - otherWidth - translationWidth -
			MIN_DOCUMENT_WIDTH - 12;
		const minimum = side === 'outline' ? MIN_OUTLINE_WIDTH : MIN_ASSISTANT_WIDTH;
		const configuredMaximum = side === 'outline'
			? MAX_OUTLINE_WIDTH
			: MAX_ASSISTANT_WIDTH;
		const maximum = Math.max(minimum, Math.min(configuredMaximum, available));
		const next = Math.round(Math.min(maximum, Math.max(minimum, value)));
		if (side === 'outline') {
			this.outlineWidth = next;
		} else {
			this.assistantWidth = next;
		}
		this.applyPanelWidths();
	}

	private applyPanelWidths(): void {
		this.contentEl.style.setProperty('--pdf-translator-outline-width', `${this.outlineWidth}px`);
		this.contentEl.style.setProperty('--pdf-translator-assistant-width', `${this.assistantWidth}px`);
	}

	private updateResizeHandleValue(
		handle: HTMLElement,
		side: 'outline' | 'assistant',
	): void {
		const width = side === 'outline' ? this.outlineWidth : this.assistantWidth;
		handle.setAttribute('aria-valuenow', String(width));
		handle.setAttribute('aria-valuemin', String(
			side === 'outline' ? MIN_OUTLINE_WIDTH : MIN_ASSISTANT_WIDTH,
		));
		handle.setAttribute('aria-valuemax', String(
			side === 'outline' ? MAX_OUTLINE_WIDTH : MAX_ASSISTANT_WIDTH,
		));
	}

	private setZoom(value: number): void {
		this.zoom = Math.min(
			MAX_ZOOM,
			Math.max(MIN_ZOOM, Math.round(value * 10) / 10),
		);
		this.zoomLabelEl?.setText(`${Math.round(this.zoom * 100)}%`);
		for (const { pageEl } of this.translationPages.values()) {
			pageEl.style.width = `${this.zoom * 100}%`;
		}
		this.scheduleVisiblePageScan(this.loadGeneration);
	}

	private setZoomAtPoint(value: number, clientX: number, clientY: number): void {
		const root = this.scrollRoot;
		if (!root) {
			this.setZoom(value);
			return;
		}
		let anchor: HTMLElement | null = null;
		let nearestDistance = Number.POSITIVE_INFINITY;
		for (const { pageEl } of this.translationPages.values()) {
			const rect = pageEl.getBoundingClientRect();
			const distance = clientY < rect.top
				? rect.top - clientY
				: clientY > rect.bottom
					? clientY - rect.bottom
					: 0;
			if (distance < nearestDistance) {
				anchor = pageEl;
				nearestDistance = distance;
			}
			if (distance === 0) {
				break;
			}
		}
		if (!anchor) {
			this.setZoom(value);
			return;
		}

		const oldZoom = this.zoom;
		const oldRect = anchor.getBoundingClientRect();
		const relativeX = Math.min(1, Math.max(0, (clientX - oldRect.left) / oldRect.width));
		const relativeY = Math.min(1, Math.max(0, (clientY - oldRect.top) / oldRect.height));
		this.setZoom(value);
		if (this.zoom === oldZoom) {
			return;
		}

		const newRect = anchor.getBoundingClientRect();
		root.scrollLeft += newRect.left + newRect.width * relativeX - clientX;
		root.scrollTop += newRect.top + newRect.height * relativeY - clientY;
	}

	private renderOutline(pages: ParsedPage[]): void {
		const panel = this.contentEl.querySelector<HTMLElement>(
			'.pdf-translator-outline-panel',
		);
		if (!panel) {
			return;
		}
		panel.empty();
		const header = panel.createDiv({ cls: 'pdf-translator-panel-header' });
		header.createEl('h2', { text: 'Outline' });
		this.createToolbarButton(header, 'panel-left-close', 'Collapse outline', () => {
			this.outlineCollapsed = true;
			this.contentEl.addClass('is-outline-collapsed');
		});
		const navigation = panel.createEl('nav', {
			cls: 'pdf-translator-outline-list',
			attr: { 'aria-label': 'Paper sections' },
		});

		for (const page of pages) {
			for (const block of page.blocks) {
				if (block.kind !== 'heading') {
					continue;
				}
				const rawText = getBlockText(block).replace(/\s+/gu, ' ').trim();
				if (!isOutlineHeading(rawText)) {
					continue;
				}
				const text = formatOutlineHeading(rawText);
				const button = navigation.createEl('button', {
					cls: 'pdf-translator-outline-item',
					text,
					attr: {
						type: 'button',
						'aria-label': `${text}, page ${page.pageNumber}`,
					},
				});
				button.dataset.pageNumber = String(page.pageNumber);
				button.addEventListener('click', () => {
					this.translationPages.get(page.pageNumber)?.pageEl.scrollIntoView({
						behavior: 'smooth',
						block: 'start',
					});
				});
				const pageItems = this.outlineItems.get(page.pageNumber) ?? [];
				pageItems.push(button);
				this.outlineItems.set(page.pageNumber, pageItems);
			}
		}
	}

	private renderAssistantPanel(): void {
		const panel = this.contentEl.querySelector<HTMLElement>(
			'.pdf-translator-assistant-panel',
		);
		if (!panel) {
			return;
		}
		panel.empty();
		const header = panel.createDiv({ cls: 'pdf-translator-panel-header' });
		header.createEl('h2', { text: 'AI assistant' });
		this.createToolbarButton(header, 'panel-right-close', 'Collapse AI assistant', () => {
			this.assistantCollapsed = true;
			this.contentEl.addClass('is-assistant-collapsed');
		});

		const content = panel.createDiv({ cls: 'pdf-translator-assistant-content' });
		this.createAssistantSection(content, 'Key terms', (body) => {
			this.assistantTermsEl = body;
			this.renderAssistantIdleState(body);
		});
		this.createAssistantSection(content, 'Three-line summary', (body) => {
			this.assistantThreeLineEl = body;
			this.renderAssistantIdleState(body);
		});
		this.createAssistantSection(content, 'Summary', (body) => {
			this.assistantSummaryEl = body;
			this.renderAssistantIdleState(body);
		}, true);
		this.createAssistantSection(content, 'Conversation', (body) => {
			this.conversationEl = body.createDiv({
				cls: 'pdf-translator-conversation',
				attr: { 'aria-live': 'polite' },
			});
			this.conversationEl.createDiv({
				cls: 'pdf-translator-conversation-empty',
				text: '还没有对话',
			});
		}, true);

		const composer = panel.createDiv({ cls: 'pdf-translator-chat-composer' });
		this.chatInputEl = composer.createEl('textarea', {
			attr: {
				placeholder: '询问这篇论文',
				'aria-label': '询问这篇论文',
			},
		});
		this.assistantModelSelect = this.createModelSelect(
			composer,
			'assistant',
			'pdf-translator-assistant-model-select',
		);
		this.chatSendEl = composer.createEl('button', {
			cls: 'clickable-icon pdf-translator-chat-send',
			attr: { type: 'button', 'aria-label': '发送消息' },
		});
		setIcon(this.chatSendEl, 'arrow-up');
		this.chatSendEl.addEventListener('click', () => {
			void this.sendChatMessage();
		});
		this.chatInputEl.addEventListener('keydown', (event) => {
			if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				void this.sendChatMessage();
			}
		});
	}

	private createAssistantSection(
		container: HTMLElement,
		title: string,
		render: (body: HTMLElement) => void,
		open = false,
	): void {
		const section = container.createEl('details', {
			cls: 'pdf-translator-assistant-section',
			attr: open ? { open: '' } : undefined,
		});
		section.createEl('summary', { text: title });
		const body = section.createDiv({ cls: 'pdf-translator-assistant-section-body' });
		render(body);
	}

	private renderAssistantIdle(): void {
		for (const element of [
			this.assistantTermsEl,
			this.assistantThreeLineEl,
			this.assistantSummaryEl,
		]) {
			if (element) {
				this.renderAssistantIdleState(element);
			}
		}
	}

	private renderAssistantIdleState(container: HTMLElement): void {
		container.empty();
		container.createDiv({
			cls: 'pdf-translator-assistant-state',
			text: '未生成',
		});
	}

	private renderAssistantLoading(container: HTMLElement): void {
		container.empty();
		container.createDiv({
			cls: 'pdf-translator-assistant-state',
			text: '正在生成...',
		});
	}

	private async loadAssistantSummary(loadGeneration: number): Promise<void> {
		if (!this.autoTranslateEnabled || this.assistantSummary) {
			return;
		}
		const requestWindow = this.contentEl.ownerDocument.defaultView;
		if (!requestWindow) {
			return;
		}
		const generation = ++this.assistantGeneration;
		this.assistantAbortController?.abort();
		const controller = new AbortController();
		this.assistantAbortController = controller;
		for (const element of [
			this.assistantTermsEl,
			this.assistantThreeLineEl,
			this.assistantSummaryEl,
		]) {
			if (element) {
				this.renderAssistantLoading(element);
			}
		}

		try {
			const summary = await generatePaperSummary(
				this.getRuntimeConfig('assistant'),
				this.getAssistantContext(),
				{ requestWindow, signal: controller.signal },
			);
			if (
				loadGeneration !== this.loadGeneration ||
				generation !== this.assistantGeneration
			) {
				return;
			}
			await this.persistSummary(summary);
			if (
				loadGeneration !== this.loadGeneration ||
				generation !== this.assistantGeneration
			) {
				return;
			}
			this.assistantSummary = summary;
			this.renderAssistantSummary(summary);
		} catch (error) {
			if (
				controller.signal.aborted ||
				loadGeneration !== this.loadGeneration ||
				generation !== this.assistantGeneration
			) {
				return;
			}
			this.renderAssistantSummaryError(error);
		} finally {
			if (this.assistantAbortController === controller) {
				this.assistantAbortController = null;
			}
		}
	}

	private async persistSummary(summary: PaperSummary): Promise<void> {
		try {
			await this.translationCache?.setSummary(summary);
		} catch (error) {
			new Notice(`Could not cache paper summary: ${getErrorMessage(error)}`);
		}
	}

	private renderAssistantSummary(summary: PaperSummary): void {
		if (this.assistantTermsEl) {
			this.assistantTermsEl.empty();
			const list = this.assistantTermsEl.createDiv({
				cls: 'pdf-translator-term-list',
			});
			for (const term of summary.keyTerms) {
				list.createSpan({ cls: 'pdf-translator-term', text: term });
			}
		}
		if (this.assistantThreeLineEl) {
			this.assistantThreeLineEl.empty();
			const list = this.assistantThreeLineEl.createEl('ol');
			for (const line of summary.threeLineSummary) {
				list.createEl('li', { text: line });
			}
		}
		if (this.assistantSummaryEl) {
			this.assistantSummaryEl.empty();
			for (const paragraph of summary.summary.split(/\n{2,}/u)) {
				if (paragraph.trim()) {
					this.assistantSummaryEl.createEl('p', { text: paragraph.trim() });
				}
			}
		}
	}

	private renderAssistantSummaryError(error: unknown): void {
		const message = getErrorMessage(error);
		for (const element of [
			this.assistantTermsEl,
			this.assistantThreeLineEl,
			this.assistantSummaryEl,
		]) {
			if (!element) {
				continue;
			}
			element.empty();
			element.createDiv({
				cls: 'pdf-translator-assistant-state is-error',
				text: message,
			});
		}
		const actionContainer = this.assistantSummaryEl?.createDiv({
			cls: 'pdf-translator-error-actions',
		});
		if (!actionContainer) {
			return;
		}
		if (getErrorAction(error) === 'configure') {
			this.createOpenSettingsButton(actionContainer);
		}
		actionContainer.createEl('button', {
			cls: 'mod-cta pdf-translator-assistant-retry',
			text: '重试生成',
			attr: { type: 'button' },
		}).addEventListener('click', () => {
			void this.loadAssistantSummary(this.loadGeneration);
		});
	}

	private async sendChatMessage(): Promise<void> {
		const input = this.chatInputEl;
		const send = this.chatSendEl;
		const requestWindow = this.contentEl.ownerDocument.defaultView;
		if (!input || !send || !requestWindow || this.chatAbortController) {
			return;
		}
		const question = input.value.trim();
		if (!question) {
			return;
		}
		input.value = '';
		const userEl = this.appendChatMessage('user', question);
		this.chatHistory.push({ role: 'user', content: question });
		const answerEl = this.appendChatMessage('assistant', '');
		answerEl.addClass('is-streaming');
		input.disabled = true;
		send.disabled = true;
		send.addClass('is-loading');
		const controller = new AbortController();
		this.chatAbortController = controller;
		let answer = '';

		try {
			answer = await chatWithPaper(
				this.getRuntimeConfig('assistant'),
				this.getAssistantContext(),
				this.assistantSummary,
				this.chatHistory,
				{
					requestWindow,
					signal: controller.signal,
					onDelta: (delta) => {
						answer += delta;
						answerEl.setText(answer);
						answerEl.scrollIntoView({ block: 'nearest' });
					},
				},
			);
			await this.renderChatAnswer(answerEl, answer);
			this.chatHistory.push({ role: 'assistant', content: answer });
		} catch (error) {
			if (!controller.signal.aborted) {
				this.chatHistory.pop();
				this.renderChatError(answerEl, userEl, question, error);
			}
		} finally {
			answerEl.removeClass('is-streaming');
			if (this.chatAbortController === controller) {
				this.chatAbortController = null;
			}
			input.disabled = false;
			send.disabled = false;
			send.removeClass('is-loading');
			input.focus();
		}
	}

	private renderChatError(
		answerEl: HTMLElement,
		userEl: HTMLElement,
		question: string,
		error: unknown,
	): void {
		answerEl.empty();
		answerEl.addClass('is-error');
		answerEl.createDiv({ text: getErrorMessage(error) });
		const actions = answerEl.createDiv({ cls: 'pdf-translator-error-actions' });
		if (getErrorAction(error) === 'configure') {
			this.createOpenSettingsButton(actions);
		}
		const retryButton = actions.createEl('button', {
			text: '重试回答',
			attr: { type: 'button' },
		});
		retryButton.addEventListener('click', () => {
			userEl.remove();
			answerEl.remove();
			if (this.chatInputEl) {
				this.chatInputEl.value = question;
			}
			void this.sendChatMessage();
		});
	}

	private async renderChatAnswer(container: HTMLElement, answer: string): Promise<void> {
		await loadMathJax();
		container.empty();
		this.renderRichTranslation(container, normalizeChatMath(answer));
		await finishRenderMath();
		container.scrollIntoView({ block: 'nearest' });
	}

	private appendChatMessage(role: ChatMessage['role'], text: string): HTMLElement {
		if (!this.conversationEl) {
			throw new Error('The conversation panel is unavailable.');
		}
		this.conversationEl.querySelector('.pdf-translator-conversation-empty')?.remove();
		return this.conversationEl.createDiv({
			cls: `pdf-translator-chat-message is-${role}`,
			text,
		});
	}

	private getAssistantContext(): PaperAssistantContext {
		const documentText = this.pages
			.map((page) => `Page ${page.pageNumber}\n${getPageText(page)}`)
			.join('\n\n')
			.slice(0, 120_000);
		return {
			title: this.documentContext.title,
			abstract: this.documentContext.abstract,
			documentText,
		};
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
			pageEl.style.width = `${this.zoom * 100}%`;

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
			const cachedTranslation = this.translationCache?.getPage(page.pageNumber);
			const bodyEl = translationSurface.createDiv({
				cls: 'pdf-translator-translation-body is-pending',
				text: cachedTranslation ? 'Loading saved translation...' : 'Waiting...',
				attr: { 'aria-busy': 'false' },
			});
			this.translationPages.set(page.pageNumber, {
				bodyEl,
				button,
				canvas,
				page,
				pageEl,
				sourceSurface,
				translationColumn,
			});
			this.pageStates.set(
				page.pageNumber,
				cachedTranslation ? 'cached' : 'idle',
			);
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
		const autoToggle = mode.createEl('button', {
			cls: 'pdf-translator-mode-toggle',
			attr: {
				type: 'button',
				'aria-label': '切换自动翻译',
			},
		});
		this.autoToggleButtons.add(autoToggle);
		autoToggle.addEventListener('click', () => {
			this.setAutoTranslateEnabled(!this.autoTranslateEnabled);
		});
		this.updateAutoTranslateButtons();
		toolbar.createSpan({
			cls: 'pdf-translator-page-number',
			text: `${pageNumber} / ${pageCount}`,
		});
		const actions = toolbar.createDiv({ cls: 'pdf-translator-page-actions' });
		const modelSelect = this.createModelSelect(
			actions,
			'translation',
			'pdf-translator-page-model-select',
		);
		this.translationModelSelects.add(modelSelect);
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

	private setAutoTranslateEnabled(enabled: boolean): void {
		if (enabled === this.autoTranslateEnabled) {
			return;
		}
		if (enabled) {
			try {
				this.getRuntimeConfig('translation');
			} catch (error) {
				const message = getErrorMessage(error);
				new Notice(message);
				if (getErrorAction(error) === 'configure') {
					this.renderConfigurationHint(error);
				}
				return;
			}
		}
		this.autoTranslateEnabled = enabled;
		this.updateAutoTranslateButtons();
		if (enabled) {
			this.scheduleVisiblePageScan(this.loadGeneration);
			if (!this.assistantSummary) {
				void this.loadAssistantSummary(this.loadGeneration);
			}
			return;
		}
		this.assistantGeneration += 1;
		this.assistantAbortController?.abort();
		this.assistantAbortController = null;
		if (!this.assistantSummary) {
			this.renderAssistantIdle();
		}
	}

	private updateAutoTranslateButtons(): void {
		for (const button of this.autoToggleButtons) {
			button.setText(this.autoTranslateEnabled ? 'ON' : 'OFF');
			button.setAttribute('aria-pressed', String(this.autoTranslateEnabled));
			button.toggleClass('is-enabled', this.autoTranslateEnabled);
		}
	}

	private createModelSelect(
		container: HTMLElement,
		purpose: ModelPurpose,
		className: string,
	): HTMLSelectElement {
		const select = container.createEl('select', {
			cls: `dropdown ${className}`,
			attr: {
				'aria-label': purpose === 'translation'
					? 'Translation model'
					: 'AI assistant model',
			},
		});
		this.populateModelSelect(select, purpose);
		select.addEventListener('change', () => {
			void this.setSelectedModel(purpose, select.value);
		});
		return select;
	}

	private populateModelSelect(
		select: HTMLSelectElement,
		purpose: ModelPurpose,
	): void {
		select.empty();
		const models = this.getModels().filter((model) => model.id.trim());
		if (models.length === 0) {
			select.createEl('option', {
				text: 'Add a model in settings',
				attr: { value: '' },
			});
			select.disabled = true;
			return;
		}
		select.disabled = false;
		for (const model of models) {
			select.createEl('option', {
				text: model.name.trim() || model.id,
				attr: { value: model.id },
			});
		}
		select.value = this.getSelectedModelId(purpose);
		select.title = models.find((model) => model.id === select.value)?.id ?? '';
	}

	private updateModelSelectors(): void {
		for (const select of this.translationModelSelects) {
			this.populateModelSelect(select, 'translation');
		}
		if (this.assistantModelSelect) {
			this.populateModelSelect(this.assistantModelSelect, 'assistant');
		}
	}

	private observeVisiblePages(documentEl: HTMLElement, generation: number): void {
		const ownerWindow = documentEl.ownerDocument.defaultView;
		if (!ownerWindow) {
			throw new Error('The reader window is unavailable.');
		}

		this.scrollRoot = documentEl;
		this.scrollWindow = ownerWindow;
		this.scrollHandler = () => {
			this.scanVisiblePages(generation, false);
			this.scheduleVisiblePageScan(generation);
		};
		this.scrollEndHandler = () => {
			this.scanVisiblePages(generation, true);
		};
		this.wheelHandler = (event) => {
			if (!event.ctrlKey) {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			this.setZoomAtPoint(
				this.zoom + (event.deltaY < 0 ? 0.1 : -0.1),
				event.clientX,
				event.clientY,
			);
		};
		documentEl.addEventListener('scroll', this.scrollHandler, { passive: true });
		documentEl.addEventListener('scrollend', this.scrollEndHandler);
		documentEl.addEventListener('wheel', this.wheelHandler, { passive: false });
		ownerWindow.addEventListener('resize', this.scrollHandler);
		this.scanVisiblePages(generation, true);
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
			this.scanVisiblePages(generation, true);
		}, 180);
	}

	private scanVisiblePages(
		generation: number,
		allowTranslation: boolean,
	): void {
		const root = this.scrollRoot;
		if (!root || generation !== this.loadGeneration) {
			return;
		}
		if (this.translationDocked && this.contentEl.clientWidth <= 860) {
			this.setTranslationDocked(false, false);
		}
		const rootRect = root.getBoundingClientRect();
		const renderMargin = rootRect.height * 1.25;
		let mostVisiblePage = 0;
		let greatestVisibility = 0;
		for (const [pageNumber, elements] of this.translationPages) {
			const pageRect = elements.pageEl.getBoundingClientRect();
			const visibleHeight = Math.max(
				0,
				Math.min(rootRect.bottom, pageRect.bottom) -
					Math.max(rootRect.top, pageRect.top),
			);
			const visibility = pageRect.height > 0 ? visibleHeight / pageRect.height : 0;
			const nearViewport =
				pageRect.bottom >= rootRect.top - renderMargin &&
				pageRect.top <= rootRect.bottom + renderMargin;
			if (nearViewport) {
				void this.ensurePageRendered(pageNumber, generation).catch((error: unknown) => {
					elements.sourceSurface.addClass('is-error');
					elements.sourceSurface.setAttribute('aria-label', getErrorMessage(error));
				});
				if (this.pageStates.get(pageNumber) === 'cached') {
					void this.renderCachedPage(pageNumber, generation);
				}
			}
			if (visibility > greatestVisibility) {
				greatestVisibility = visibility;
				mostVisiblePage = pageNumber;
			}
			if (
				allowTranslation &&
				this.autoTranslateEnabled &&
				this.pageStates.get(pageNumber) === 'idle' &&
				visibility >= 0.35
			) {
				void this.startPageTranslation(pageNumber, false, generation);
			}
		}
		if (mostVisiblePage > 0) {
			this.activePageNumber = mostVisiblePage;
			this.updateDockedTranslationPage(mostVisiblePage);
			this.setActiveOutlinePage(mostVisiblePage);
		}
	}

	private setActiveOutlinePage(pageNumber: number): void {
		for (const [itemPage, items] of this.outlineItems) {
			for (const item of items) {
				item.toggleClass('is-active', itemPage === pageNumber);
			}
		}
	}

	private async renderCachedPage(
		pageNumber: number,
		loadGeneration: number,
	): Promise<void> {
		if (
			loadGeneration !== this.loadGeneration ||
			this.pageStates.get(pageNumber) !== 'cached'
		) {
			return;
		}
		const elements = this.translationPages.get(pageNumber);
		const translation = this.translationCache?.getPage(pageNumber);
		if (!elements || !translation) {
			this.pageStates.set(pageNumber, 'idle');
			return;
		}
		this.pageStates.set(pageNumber, 'loading');
		try {
			await this.renderPageTranslation(elements, translation);
			if (loadGeneration === this.loadGeneration) {
				this.pageStates.set(
					pageNumber,
					translation.issues?.length ? 'partial' : 'complete',
				);
			}
		} catch (error) {
			if (loadGeneration === this.loadGeneration) {
				this.pageStates.set(pageNumber, 'error');
				this.renderPageTranslationError(elements, error);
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
		if (
			state === 'loading' ||
			((state === 'complete' || state === 'partial') && !retry)
		) {
			return;
		}
		const elements = this.translationPages.get(pageNumber);
		if (!elements) {
			return;
		}

		const requestGeneration = (this.pageRequestGenerations.get(pageNumber) ?? 0) + 1;
		this.pageRequestGenerations.set(pageNumber, requestGeneration);
		this.pageAbortControllers.get(pageNumber)?.abort();
		const abortController = new AbortController();
		this.pageAbortControllers.set(pageNumber, abortController);
		this.pageStates.set(pageNumber, 'loading');
		this.setPageLoading(elements, 'Rendering page...');

		try {
			await this.ensurePageRendered(pageNumber, loadGeneration);
			if (!this.isCurrentPageRequest(pageNumber, requestGeneration, loadGeneration)) {
				return;
			}

			this.setPageLoading(elements, `Translating page ${pageNumber}...`);
			await this.preparePageTranslationStream(elements);
			const config = this.getRuntimeConfig('translation');
			const requestWindow = elements.canvas.ownerDocument.defaultView;
			if (!requestWindow) {
				throw new Error('The reader window is unavailable.');
			}
			const translations = await translatePage(
				config,
				elements.page,
				this.getPageContext(pageNumber),
				elements.canvas.toDataURL('image/png'),
				{
					requestWindow,
					signal: abortController.signal,
					onBlock: async (block) => {
						if (!this.isCurrentPageRequest(
							pageNumber,
							requestGeneration,
							loadGeneration,
						)) {
							return;
						}
						await this.appendStreamedTranslationBlock(elements, block);
					},
				},
			);
			if (!this.isCurrentPageRequest(pageNumber, requestGeneration, loadGeneration)) {
				return;
			}

			await this.renderPageTranslation(elements, translations);
			this.pageStates.set(
				pageNumber,
				translations.issues?.length ? 'partial' : 'complete',
			);
			await this.persistPageTranslation(pageNumber, translations);
		} catch (error) {
			if (this.isCurrentPageRequest(pageNumber, requestGeneration, loadGeneration)) {
				this.pageStates.set(pageNumber, 'error');
				this.renderPageTranslationError(elements, error);
			}
		} finally {
			if (this.pageAbortControllers.get(pageNumber) === abortController) {
				this.pageAbortControllers.delete(pageNumber);
			}
			if (this.isCurrentPageRequest(pageNumber, requestGeneration, loadGeneration)) {
				elements.button.disabled = false;
				elements.button.removeClass('is-loading');
			}
		}
	}

	private async persistPageTranslation(
		pageNumber: number,
		translation: TranslationDocument,
	): Promise<void> {
		try {
			await this.translationCache?.setPage(pageNumber, translation);
		} catch (error) {
			new Notice(
				`Could not cache translation for page ${pageNumber}: ${getErrorMessage(error)}`,
			);
		}
	}

	private async ensurePageRendered(
		pageNumber: number,
		loadGeneration: number,
	): Promise<void> {
		if (loadGeneration !== this.loadGeneration) {
			return;
		}
		const elements = this.translationPages.get(pageNumber);
		const document = this.pdfDocument;
		if (!elements || !document) {
			throw new Error(`Page ${pageNumber} is unavailable.`);
		}
		const ownerWindow = elements.canvas.ownerDocument.defaultView;
		const pixelRatio = Math.min(ownerWindow?.devicePixelRatio ?? 1, 2);
		const displayWidth = Math.max(
			elements.sourceSurface.getBoundingClientRect().width,
			elements.page.width * 1.4,
		);
		const targetCanvasWidth = Math.ceil(displayWidth * pixelRatio);
		if ((this.renderedCanvasWidths.get(pageNumber) ?? 0) >= targetCanvasWidth * 0.92) {
			return;
		}

		const existing = this.pageRenderPromises.get(pageNumber);
		if (existing) {
			await existing;
			await this.ensurePageRendered(pageNumber, loadGeneration);
			return;
		}

		const rendering = (async () => {
			const pdfPage = await document.getPage(pageNumber);
			try {
				if (loadGeneration !== this.loadGeneration) {
					return;
				}
				const renderedWidth = await renderPdfPage(
					pdfPage,
					elements.canvas,
					displayWidth,
				);
				if (loadGeneration === this.loadGeneration) {
					this.renderedCanvasWidths.set(pageNumber, renderedWidth);
					elements.sourceSurface.removeClass('is-error');
				}
			} finally {
				pdfPage.cleanup();
			}
		})();
		this.pageRenderPromises.set(pageNumber, rendering);
		try {
			await rendering;
		} finally {
			if (this.pageRenderPromises.get(pageNumber) === rendering) {
				this.pageRenderPromises.delete(pageNumber);
			}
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
		elements.bodyEl.removeClass('is-pending', 'is-error', 'is-streaming');
		elements.bodyEl.setAttribute('aria-busy', 'true');
		elements.bodyEl.setText(text);
		this.pruneDetachedSegmentElements();
	}

	private async preparePageTranslationStream(
		elements: TranslationPageElements,
	): Promise<void> {
		await loadMathJax();
		elements.bodyEl.empty();
		elements.bodyEl.removeClass('is-loading', 'is-pending', 'is-error');
		elements.bodyEl.addClass('is-streaming');
		elements.bodyEl.setAttribute('aria-busy', 'true');
		this.pruneDetachedSegmentElements();
	}

	private async appendStreamedTranslationBlock(
		elements: TranslationPageElements,
		block: TranslationBlock,
	): Promise<void> {
		this.renderTranslationBlock(elements.bodyEl, elements.page, block);
		await finishRenderMath();
	}

	private async renderPageTranslation(
		elements: TranslationPageElements,
		translations: TranslationDocument,
	): Promise<void> {
		await loadMathJax();
		const { bodyEl, page } = elements;
		bodyEl.empty();
		bodyEl.removeClass('is-loading', 'is-pending', 'is-error', 'is-streaming');
		bodyEl.setAttribute('aria-busy', 'false');

		const issuesByAnchor = new Map<string, TranslationIssue[]>();
		for (const issue of translations.issues ?? []) {
			const key = issue.anchorBlockId ?? '';
			const anchoredIssues = issuesByAnchor.get(key) ?? [];
			anchoredIssues.push(issue);
			issuesByAnchor.set(key, anchoredIssues);
		}

		for (const translatedBlock of translations.blocks) {
			this.renderTranslationBlock(bodyEl, page, translatedBlock);
			for (const blockId of translatedBlock.sourceBlockIds) {
				const anchoredIssues = issuesByAnchor.get(blockId);
				if (anchoredIssues) {
					this.renderTranslationIssues(bodyEl, page.pageNumber, anchoredIssues);
					issuesByAnchor.delete(blockId);
				}
			}
		}
		for (const remainingIssues of issuesByAnchor.values()) {
			this.renderTranslationIssues(bodyEl, page.pageNumber, remainingIssues);
		}

		await finishRenderMath();
	}

	private renderTranslationIssues(
		bodyEl: HTMLElement,
		pageNumber: number,
		issues: TranslationIssue[],
	): void {
		const warning = bodyEl.createDiv({
			cls: 'pdf-translator-translation-warning',
			attr: { role: 'status' },
		});
		const header = warning.createDiv({
			cls: 'pdf-translator-translation-warning-header',
		});
		setIcon(header.createSpan(), 'triangle-alert');
		header.createEl('strong', { text: '此处翻译可能不完整' });
		const messages = warning.createEl('ul');
		for (const issue of issues) {
			messages.createEl('li', { text: issue.message });
			if (issue.rawTranslation) {
				const raw = warning.createDiv({
					cls: 'pdf-translator-translation-warning-output',
				});
				raw.createDiv({
					cls: 'pdf-translator-translation-warning-label',
					text: '未能对齐的模型输出',
				});
				this.renderRichTranslation(raw, issue.rawTranslation);
			}
		}
		const retryButton = warning.createEl('button', {
			text: '重新翻译本页',
			attr: { type: 'button' },
		});
		retryButton.addEventListener('click', () => {
			void this.startPageTranslation(pageNumber, true);
		});
	}

	private renderTranslationBlock(
		bodyEl: HTMLElement,
		page: ParsedPage,
		translatedBlock: TranslationBlock,
	): void {
		const sourceSegments = new Map(
			page.segments.map((segment) => [segment.id, segment]),
		);
		const blockEl = this.createTranslationBlock(bodyEl, translatedBlock.kind);
		for (const [segmentIndex, segment] of translatedBlock.segments.entries()) {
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
			const translation = translatedBlock.kind === 'list-item' && segmentIndex === 0
				? stripLeadingListMarker(segment.translation)
				: segment.translation;
			this.renderRichTranslation(segmentEl, translation);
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
		if (
			pageNumber !== null &&
			!isReadableTranslationState(this.pageStates.get(pageNumber))
		) {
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

	private renderPageTranslationError(
		elements: TranslationPageElements,
		error: unknown,
		showNotice = true,
	): void {
		const message = getErrorMessage(error);
		elements.bodyEl.empty();
		elements.bodyEl.removeClass('is-loading', 'is-pending', 'is-streaming');
		elements.bodyEl.addClass('is-error');
		elements.bodyEl.setAttribute('aria-busy', 'false');
		const content = elements.bodyEl.createDiv({
			cls: 'pdf-translator-error-content',
		});
		content.createDiv({ text: message });
		const actions = content.createDiv({ cls: 'pdf-translator-error-actions' });
		if (getErrorAction(error) === 'configure') {
			this.createOpenSettingsButton(actions);
		}
		const retryButton = actions.createEl('button', {
			cls: 'mod-cta',
			text: '重试翻译',
			attr: { type: 'button' },
		});
		retryButton.addEventListener('click', () => {
			void this.startPageTranslation(elements.page.pageNumber, true);
		});
		if (showNotice) {
			new Notice(message);
		}
	}

	private renderConfigurationHint(error: unknown): void {
		const elements = this.translationPages.get(this.activePageNumber) ??
			this.translationPages.values().next().value;
		if (elements) {
			this.renderPageTranslationError(elements, error, false);
		}
	}

	private createOpenSettingsButton(container: HTMLElement): void {
		const button = container.createEl('button', {
			text: '查看配置位置',
			attr: { type: 'button' },
		});
		button.addEventListener('click', () => {
			new Notice('请打开设置，在第三方插件列表中选择本插件。');
		});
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

	private abortPageRequests(): void {
		for (const controller of this.pageAbortControllers.values()) {
			controller.abort();
		}
		this.pageAbortControllers.clear();
	}

	private abortAssistantRequests(): void {
		this.assistantGeneration += 1;
		this.assistantAbortController?.abort();
		this.chatAbortController?.abort();
		this.assistantAbortController = null;
		this.chatAbortController = null;
	}

	private disconnectVisibilityTracking(): void {
		if (this.scrollRoot && this.scrollHandler) {
			this.scrollRoot.removeEventListener('scroll', this.scrollHandler);
		}
		if (this.scrollRoot && this.scrollEndHandler) {
			this.scrollRoot.removeEventListener('scrollend', this.scrollEndHandler);
		}
		if (this.scrollRoot && this.wheelHandler) {
			this.scrollRoot.removeEventListener('wheel', this.wheelHandler);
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
		this.wheelHandler = null;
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

function isOutlineHeading(value: string): boolean {
	if (!value || value.length > 120) {
		return false;
	}
	const normalized = repairSpacedHeading(value);
	if (/^(abstract|published|table|figure)\b/iu.test(normalized)) {
		return false;
	}
	if (/^(introduction|related work|method|methods|experiment|experiments|conclusion|conclusions|references|acknowledgements?)$/iu.test(normalized)) {
		return true;
	}
	const match = /^\d+(?:\.\d+)*\s+(.+)$/u.exec(normalized);
	if (!match?.[1] || match[1].split(/\s+/u).length > 12) {
		return false;
	}
	const letters = [...match[1]].filter((character) => /\p{L}/u.test(character));
	if (letters.length === 0) {
		return false;
	}
	const uppercase = letters.filter(
		(character) => character === character.toUpperCase(),
	).length;
	return uppercase / letters.length >= 0.72;
}

function formatOutlineHeading(value: string): string {
	const normalized = repairSpacedHeading(value);
	const match = /^(\d+(?:\.\d+)*)\s+(.+)$/u.exec(normalized);
	const prefix = match?.[1] ? `${match[1]} ` : '';
	const title = match?.[2] ?? normalized;
	const formatted = title.toLowerCase().replace(
		/(^|[\s-])\p{L}/gu,
		(valuePart) => valuePart.toUpperCase(),
	);
	return `${prefix}${formatted}`
		.replace(/\bAi\b/gu, 'AI')
		.replace(/\bKnn\b/gu, 'KNN')
		.replace(/\b3d\b/giu, '3D');
}

function repairSpacedHeading(value: string): string {
	return value
		.replace(/\b([A-Z])\s+(?=[A-Z])/gu, '$1')
		.replace(/\s*-\s*/gu, '-')
		.replace(/\s+/gu, ' ')
		.trim();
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

function normalizeChatMath(value: string): string {
	return value
		.split(/(\n{2,})/u)
		.map((block) => {
			const trimmed = block.trim();
			if (
				!trimmed ||
				block.startsWith('\n\n') ||
				/\$|\\\[|\\\(/u.test(trimmed) ||
				!looksLikeBareMathBlock(trimmed)
			) {
				return block;
			}
			const latex = trimmed
				.replace(/[Σ∑]/gu, '\\sum')
				.replace(/\blog\s*(?=\()/gu, '\\log')
				.replace(/\bexp\s*(?=\()/gu, '\\exp')
				.replace(/\n+/gu, ' \\\\ ');
			return `$$${latex}$$`;
		})
		.join('');
}

function looksLikeBareMathBlock(value: string): boolean {
	if (/\p{Script=Han}/u.test(value)) {
		return false;
	}
	const signals = value.match(/[=_^]|[Σ∑]|\\[A-Za-z]+|\b(?:log|exp)\s*\(/gu) ?? [];
	return signals.length >= 2 && (value.includes('=') || /[Σ∑]|\\[A-Za-z]+/u.test(value));
}

function stripLeadingListMarker(value: string): string {
	return value.replace(/^(?:[\s\u00a0]*[•·●▪◦‣⁃*-])+[\s\u00a0]*/u, '');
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

function isReadableTranslationState(
	state: PageTranslationState | undefined,
): boolean {
	return state === 'complete' || state === 'partial';
}

function getErrorAction(error: unknown): UserFacingError['action'] | null {
	return error instanceof UserFacingError ? error.action : null;
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : '发生了意外错误，请重试。';
}
