import { Notice, Plugin, TAbstractFile, TFile } from 'obsidian';
import {
	PDF_TRANSLATOR_VIEW_TYPE,
	PdfTranslatorView,
} from './pdf-translator-view';
import { getRuntimeConfig } from './runtime-config';
import {
	DEFAULT_SETTINGS,
	PdfTranslatorSettings,
	PdfTranslatorSettingTab,
} from './settings';

export default class PdfTranslatorPlugin extends Plugin {
	settings!: PdfTranslatorSettings;

	async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new PdfTranslatorSettingTab(this.app, this));
		this.registerView(
			PDF_TRANSLATOR_VIEW_TYPE,
			(leaf) => new PdfTranslatorView(
				leaf,
				() => getRuntimeConfig(this.app, this.settings),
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
	}

	private async loadSettings(): Promise<void> {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			(await this.loadData()) as Partial<PdfTranslatorSettings>,
		);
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
