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
	ConfiguredModel,
	DEFAULT_SETTINGS,
	PdfTranslatorSettings,
	PdfTranslatorSettingTab,
	isTranslationLanguage,
	normalizeConfiguredModels,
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
				(purpose) => getRuntimeConfig(this.app, this.settings, purpose),
				() => this.settings.models,
				(purpose) => purpose === 'translation'
					? this.settings.translationModelId
					: this.settings.assistantModelId,
				async (purpose, modelId) => {
					const key = purpose === 'translation'
						? 'translationModelId'
						: 'assistantModelId';
					this.settings[key] = modelId;
					await this.saveSettings();
				},
				() => this.settings.translationLanguage,
				() => this.settings.translationFontSize,
				(file, language): Promise<PdfTranslationCache> =>
					this.translationCacheStore.open(file, language),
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
		const stored = (await this.loadData()) as Partial<PdfTranslatorSettings> & {
			modelId?: string;
			modelIds?: unknown;
		};
		const {
			modelId: storedModelId,
			modelIds: storedModelIds,
			...currentSettings
		} = stored;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, currentSettings);
		const legacyModelId = storedModelId?.trim() ?? '';
		if (!this.settings.translationModelId.trim()) {
			this.settings.translationModelId = legacyModelId;
		}
		if (!this.settings.assistantModelId.trim()) {
			this.settings.assistantModelId = legacyModelId;
		}
		const storedModels = Array.isArray(this.settings.models)
			? this.settings.models.filter(isConfiguredModel)
			: [];
		const legacyModelIds = Array.isArray(storedModelIds)
			? storedModelIds.filter((value): value is string => typeof value === 'string')
			: [];
		const migratedIds = [
			...legacyModelIds,
			legacyModelId,
			this.settings.translationModelId,
			this.settings.assistantModelId,
		]
			.map((value) => value.trim())
			.filter(Boolean);
		this.settings.models = normalizeConfiguredModels([
			...storedModels,
			...migratedIds.map((id) => ({ id, name: id })),
		]);
		const availableIds = this.settings.models
			.map((model) => model.id)
			.filter(Boolean);
		const fallbackModel = availableIds[0] ?? '';
		if (!availableIds.includes(this.settings.translationModelId)) {
			this.settings.translationModelId = fallbackModel;
		}
		if (!availableIds.includes(this.settings.assistantModelId)) {
			this.settings.assistantModelId = fallbackModel;
		}
		if (!isTranslationLanguage(this.settings.translationLanguage)) {
			this.settings.translationLanguage = DEFAULT_SETTINGS.translationLanguage;
		}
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

function isConfiguredModel(value: unknown): value is ConfiguredModel {
	return typeof value === 'object' && value !== null &&
		'id' in value && typeof value.id === 'string' &&
		'name' in value && typeof value.name === 'string';
}

function isPdf(file: TAbstractFile | null): file is TFile {
	return file instanceof TFile && file.extension.toLowerCase() === 'pdf';
}
