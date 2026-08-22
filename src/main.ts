import { Notice, Plugin, TAbstractFile, TFile } from 'obsidian';
import {
	PDF_TRANSLATOR_VIEW_TYPE,
	PdfTranslatorView,
} from './pdf-translator-view';
import { getRuntimeConfig } from './runtime-config';
import {
	PdfTranslationCache,
	TranslationCacheStore,
} from './translation-cache';
import {
	DEFAULT_SETTINGS,
	PdfTranslatorSettings,
	PdfTranslatorSettingTab,
} from './settings';

export default class PdfTranslatorPlugin extends Plugin {
	settings!: PdfTranslatorSettings;
	private translationCacheStore!: TranslationCacheStore;

	async onload(): Promise<void> {
		await this.loadSettings();
		const pluginDirectory = this.manifest.dir ??
			`${this.app.vault.configDir}/plugins/${this.manifest.id}`;
		this.translationCacheStore = new TranslationCacheStore(this.app, pluginDirectory);
		this.addSettingTab(new PdfTranslatorSettingTab(this.app, this));
		this.registerView(
			PDF_TRANSLATOR_VIEW_TYPE,
			(leaf) => new PdfTranslatorView(
				leaf,
				() => getRuntimeConfig(this.app, this.settings),
				() => this.settings.translationFontSize,
				(file): Promise<PdfTranslationCache> => this.translationCacheStore.open(file),
			),
		);

		this.addCommand({
			id: 'open-pdf-translator',
			name: 'Open translation view',
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!isPdf(file)) {
					return false;
				}
				if (!checking) {
					void this.openTranslator(file);
				}
				return true;
			},
		});

		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				if (!isPdf(file)) {
					return;
				}
				menu.addItem((item) => {
					item.setTitle('Open in PDF translator')
						.setIcon('languages')
						.setSection('open')
						.onClick(() => {
							void this.openTranslator(file);
						});
				});
			}),
		);

		this.addRibbonIcon('languages', 'Open PDF translator', () => {
			const file = this.app.workspace.getActiveFile();
			if (!isPdf(file)) {
				new Notice('Open a PDF first.');
				return;
			}
			void this.openTranslator(file);
		});
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		for (const leaf of this.app.workspace.getLeavesOfType(PDF_TRANSLATOR_VIEW_TYPE)) {
			if (leaf.view instanceof PdfTranslatorView) {
				leaf.view.applySettings();
			}
		}
	}

	private async loadSettings(): Promise<void> {
		const stored = (await this.loadData()) as Partial<PdfTranslatorSettings>;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, stored);
		const fontSize = Number(this.settings.translationFontSize);
		this.settings.translationFontSize = [14, 16, 18, 20, 22, 24].includes(fontSize)
			? fontSize
			: DEFAULT_SETTINGS.translationFontSize;
	}

	private async openTranslator(file: TFile): Promise<void> {
		const leaf = this.app.workspace.getLeaf('tab');
		await leaf.setViewState({
			type: PDF_TRANSLATOR_VIEW_TYPE,
			state: { file: file.path },
			active: true,
		});
		await this.app.workspace.revealLeaf(leaf);
	}
}

function isPdf(file: TAbstractFile | null): file is TFile {
	return file instanceof TFile && file.extension.toLowerCase() === 'pdf';
}
