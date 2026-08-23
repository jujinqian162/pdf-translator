import { App } from 'obsidian';
import { ConfigurationError } from './model-api';
import {
	PdfTranslatorSettings,
	TranslationLanguage,
} from './settings';

export type ModelPurpose = 'translation' | 'assistant';

export interface RuntimeConfig {
	apiKey: string;
	baseUrl: string;
	modelId: string;
	targetLanguage: TranslationLanguage;
}

export function getRuntimeConfig(
	app: App,
	settings: PdfTranslatorSettings,
	purpose: ModelPurpose,
): RuntimeConfig {
	const baseUrl = settings.apiBaseUrl.trim().replace(/\/+$/u, '');
	const modelId = purpose === 'translation'
		? settings.translationModelId.trim()
		: settings.assistantModelId.trim();
	const secretId = settings.apiKeySecretId.trim();

	if (!baseUrl) {
		throw new ConfigurationError(
			'尚未配置 API 地址。请先打开插件设置完成模型连接配置。',
		);
	}
	validateBaseUrl(baseUrl);
	if (!modelId) {
		throw new ConfigurationError(
			purpose === 'translation'
				? '尚未选择翻译模型。请先在阅读器的译文工具栏中选择模型。'
				: '尚未选择 AI 助手模型。请先在问答输入框底部选择模型。',
		);
	}
	if (!secretId) {
		throw new ConfigurationError(
			'尚未配置 API key。请先在 Keychain 中创建 secret，再在插件设置中选择它。',
		);
	}

	const apiKey = app.secretStorage.getSecret(secretId);
	if (!apiKey) {
		throw new ConfigurationError(
			`当前设备无法读取 API key secret“${secretId}”。请在 Settings → Keychain 中重新创建或选择。`,
		);
	}

	return {
		apiKey,
		baseUrl,
		modelId,
		targetLanguage: settings.translationLanguage,
	};
}

function validateBaseUrl(value: string): void {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new ConfigurationError('API 地址格式无效。请在插件设置中填写完整 URL。');
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		throw new ConfigurationError('API 地址必须使用 HTTP 或 HTTPS。');
	}
}
