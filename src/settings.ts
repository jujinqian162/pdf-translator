import {
	App,
	DropdownComponent,
	PluginSettingTab,
	SecretComponent,
	setIcon,
	Setting,
} from 'obsidian';
import type PdfTranslatorPlugin from './main';

export const TRANSLATION_LANGUAGES = {
	'Simplified Chinese': '简体中文',
	'Traditional Chinese': '繁體中文',
	English: 'English',
	Japanese: '日本語',
	Korean: '한국어',
	Spanish: 'Español',
	French: 'Français',
	German: 'Deutsch',
	Portuguese: 'Português',
	Russian: 'Русский',
} as const;

export type TranslationLanguage = keyof typeof TRANSLATION_LANGUAGES;

export interface ConfiguredModel {
	id: string;
	name: string;
}

export interface PdfTranslatorSettings {
	apiBaseUrl: string;
	models: ConfiguredModel[];
	translationModelId: string;
	assistantModelId: string;
	apiKeySecretId: string;
	translationLanguage: TranslationLanguage;
	translationFontSize: number;
}

export const DEFAULT_SETTINGS: PdfTranslatorSettings = {
	apiBaseUrl: '',
	models: [],
	translationModelId: '',
	assistantModelId: '',
	apiKeySecretId: '',
	translationLanguage: 'Simplified Chinese',
	translationFontSize: 16,
};

export class PdfTranslatorSettingTab extends PluginSettingTab {
	private readonly plugin: PdfTranslatorPlugin;

	constructor(app: App, plugin: PdfTranslatorPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	getSettingDefinitions(): Array<Record<string, unknown>> {
		return [
			{
				name: 'Translation language',
				desc: 'Language used for page translations, summaries, and answers.',
				control: {
					type: 'dropdown',
					key: 'translationLanguage',
					options: TRANSLATION_LANGUAGES,
				},
			},
			{
				name: 'API base URL',
				desc: 'OpenAI-compatible API endpoint, without /chat/completions.',
				control: {
					type: 'text',
					key: 'apiBaseUrl',
					placeholder: 'API endpoint',
				},
			},
			{
				name: 'Available models',
				desc: 'Add the display name and exact API model ID for each model.',
				render: (setting: Setting) => {
					this.renderModelManager(setting);
				},
			},
			{
				name: 'Translation font size',
				desc: 'Font size used in translated page content.',
				render: (setting: Setting) => {
					const dropdown = new DropdownComponent(setting.controlEl);
					for (const size of [14, 16, 18, 20, 22, 24]) {
						dropdown.addOption(String(size), `${size} px`);
					}
					dropdown
						.setValue(String(this.plugin.settings.translationFontSize))
						.onChange(async (value) => {
							this.plugin.settings.translationFontSize = Number(value);
							await this.plugin.saveSettings();
						});
				},
			},
			{
				name: 'API key secret',
				desc: 'Create the API key in the keychain, then select its secret name here.',
				render: (setting: Setting) => {
					new SecretComponent(this.app, setting.controlEl)
						.setValue(this.plugin.settings.apiKeySecretId)
						.onChange(async (value) => {
							this.plugin.settings.apiKeySecretId = value.trim();
							await this.plugin.saveSettings();
						});
				},
			},
		];
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName('Translation')
			.setHeading();

		new Setting(containerEl)
			.setName('Translation language')
			.setDesc('Language used for page translations, summaries, and answers.')
			.addDropdown((dropdown) => {
				for (const [value, label] of Object.entries(TRANSLATION_LANGUAGES)) {
					dropdown.addOption(value, label);
				}
				dropdown
					.setValue(this.plugin.settings.translationLanguage)
					.onChange(async (value) => {
						if (isTranslationLanguage(value)) {
							this.plugin.settings.translationLanguage = value;
							await this.plugin.saveSettings();
						}
					});
			});

		new Setting(containerEl)
			.setName('Model connection')
			.setHeading();

		new Setting(containerEl)
			.setName('API base URL')
			.setDesc('OpenAI-compatible API endpoint, without /chat/completions.')
			.addText((text) => {
				text.setPlaceholder('API endpoint')
					.setValue(this.plugin.settings.apiBaseUrl)
					.onChange(async (value) => {
						this.plugin.settings.apiBaseUrl = value.trim();
						await this.plugin.saveSettings();
					});
			});

		const availableModels = new Setting(containerEl)
			.setName('Available models')
			.setDesc('Add the display name and exact API model ID for each model.');
		this.renderModelManager(availableModels);

		new Setting(containerEl)
			.setName('Translation font size')
			.setDesc('Font size used in translated page content.')
			.addDropdown((dropdown) => {
				for (const size of [14, 16, 18, 20, 22, 24]) {
					dropdown.addOption(String(size), `${size} px`);
				}
				dropdown
					.setValue(String(this.plugin.settings.translationFontSize))
					.onChange(async (value) => {
						this.plugin.settings.translationFontSize = Number(value);
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName('API key secret')
			.setDesc('Create the API key in the keychain, then select its secret name here.')
			.addComponent((element) =>
				new SecretComponent(this.app, element)
					.setValue(this.plugin.settings.apiKeySecretId)
					.onChange(async (value) => {
						this.plugin.settings.apiKeySecretId = value.trim();
						await this.plugin.saveSettings();
					}),
			);
	}

	private renderModelManager(setting: Setting): void {
		setting.settingEl.addClass('pdf-translator-model-manager-setting');
		setting.controlEl.empty();
		setting.settingEl.querySelector('.pdf-translator-model-list')?.remove();
		const addButton = setting.controlEl.createEl('button', {
			cls: 'mod-cta pdf-translator-add-model',
			attr: { type: 'button' },
		});
		setIcon(addButton, 'plus');
		addButton.createSpan({ text: 'Add model' });
		addButton.addEventListener('click', () => {
			void this.addModel(setting);
		});

		const list = setting.settingEl.createDiv({
			cls: 'pdf-translator-model-list',
		});
		if (this.plugin.settings.models.length === 0) {
			list.createDiv({
				cls: 'pdf-translator-model-empty',
				text: 'No models configured.',
			});
			return;
		}

		for (const [index, model] of this.plugin.settings.models.entries()) {
			const row = list.createDiv({ cls: 'pdf-translator-model-row' });
			const nameInput = row.createEl('input', {
				cls: 'pdf-translator-model-name',
				attr: {
					type: 'text',
					placeholder: 'Display name',
					'aria-label': `Model ${index + 1} display name`,
				},
			});
			nameInput.value = model.name;
			nameInput.addEventListener('change', () => {
				model.name = nameInput.value.trim();
				void this.plugin.saveSettings();
			});

			const idInput = row.createEl('input', {
				cls: 'pdf-translator-model-id',
				attr: {
					type: 'text',
					placeholder: 'Model ID',
					'aria-label': `Model ${index + 1} ID`,
				},
			});
			idInput.value = model.id;
			idInput.addEventListener('change', () => {
				const previousId = model.id;
				model.id = idInput.value.trim();
				this.reconcileModelSelections(previousId, model.id);
				void this.plugin.saveSettings();
			});

			const deleteButton = row.createEl('button', {
				cls: 'clickable-icon pdf-translator-model-delete',
				attr: {
					type: 'button',
					'aria-label': `Delete model ${model.name || model.id || index + 1}`,
					'data-tooltip-position': 'top',
				},
			});
			setIcon(deleteButton, 'trash-2');
			deleteButton.addEventListener('click', () => {
				void this.deleteModel(setting, index);
			});
		}
	}

	private async addModel(setting: Setting): Promise<void> {
		this.plugin.settings.models.push({ id: '', name: '' });
		await this.plugin.saveSettings();
		this.renderModelManager(setting);
	}

	private async deleteModel(setting: Setting, index: number): Promise<void> {
		const [removed] = this.plugin.settings.models.splice(index, 1);
		this.reconcileModelSelections(removed?.id ?? '', '');
		await this.plugin.saveSettings();
		this.renderModelManager(setting);
	}

	private reconcileModelSelections(previousId: string, nextId: string): void {
		const availableIds = this.plugin.settings.models
			.map((model) => model.id.trim())
			.filter(Boolean);
		const fallback = availableIds[0] ?? '';
		for (const key of ['translationModelId', 'assistantModelId'] as const) {
			if (previousId && this.plugin.settings[key] === previousId && nextId) {
				this.plugin.settings[key] = nextId;
			} else if (!availableIds.includes(this.plugin.settings[key])) {
				this.plugin.settings[key] = fallback;
			}
		}
	}
}

export function normalizeConfiguredModels(
	values: ConfiguredModel[],
): ConfiguredModel[] {
	const seenIds = new Set<string>();
	return values.flatMap((value) => {
		const id = value.id.trim();
		const name = value.name.trim();
		if (id && seenIds.has(id)) {
			return [];
		}
		if (id) {
			seenIds.add(id);
		}
		return [{ id, name }];
	});
}

export function isTranslationLanguage(value: string): value is TranslationLanguage {
	return Object.keys(TRANSLATION_LANGUAGES).includes(value);
}
