import { Notice, Plugin, TAbstractFile, TFile } from 'obsidian';
import {
	PDF_TRANSLATOR_VIEW_TYPE,
	PdfTranslatorView,
} from './pdf-translator-view';

export default class PdfTranslatorPlugin extends Plugin {
	onload(): void {
		this.registerView(
			PDF_TRANSLATOR_VIEW_TYPE,
			(leaf) => new PdfTranslatorView(leaf, this.manifest),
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
