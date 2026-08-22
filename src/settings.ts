import {
	App,
	DropdownComponent,
	PluginSettingTab,
	SecretComponent,
	Setting,
} from 'obsidian';
import type PdfTranslatorPlugin from './main';

export interface PdfTranslatorSettings {
	apiBaseUrl: string;
	modelId: string;
	apiKeySecretId: string;
	translationFontSize: number;
}

export const DEFAULT_SETTINGS: PdfTranslatorSettings = {
	apiBaseUrl: '',
	modelId: '',
	apiKeySecretId: '',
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
				name: 'API base URL',
				desc: 'OpenAI-compatible API endpoint, without /chat/completions.',
				control: {
					type: 'text',
					key: 'apiBaseUrl',
					placeholder: 'API endpoint',
				},
			},
			{
				name: 'Model ID',
				desc: 'Exact model identifier accepted by the API provider.',
				control: {
					type: 'text',
					key: 'modelId',
					placeholder: 'Model identifier',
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

		new Setting(containerEl)
			.setName('Model ID')
			.setDesc('Exact model identifier accepted by the API provider.')
			.addText((text) => {
				text.setPlaceholder('Model identifier')
					.setValue(this.plugin.settings.modelId)
					.onChange(async (value) => {
						this.plugin.settings.modelId = value.trim();
						await this.plugin.saveSettings();
					});
			});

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
}
