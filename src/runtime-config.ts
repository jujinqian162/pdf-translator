import { App } from 'obsidian';
import { PdfTranslatorSettings } from './settings';

export interface RuntimeConfig {
	apiKey: string;
	baseUrl: string;
	modelId: string;
}

export function getRuntimeConfig(
	app: App,
	settings: PdfTranslatorSettings,
): RuntimeConfig {
	const baseUrl = settings.apiBaseUrl.trim().replace(/\/+$/u, '');
	const modelId = settings.modelId.trim();
	const secretId = settings.apiKeySecretId.trim();

	if (!baseUrl) {
		throw new Error('API base URL is missing. Configure it in the plugin settings.');
	}
	validateBaseUrl(baseUrl);
	if (!modelId) {
		throw new Error('Model ID is missing. Configure it in the plugin settings.');
	}
	if (!secretId) {
		throw new Error('API key secret is missing. Select one in the plugin settings.');
	}

	const apiKey = app.secretStorage.getSecret(secretId);
	if (!apiKey) {
		throw new Error(
			`API key secret "${secretId}" is unavailable on this device. Add it in Settings → Keychain.`,
		);
	}

	return { apiKey, baseUrl, modelId };
}

function validateBaseUrl(value: string): void {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error('API base URL must be a valid URL.');
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		throw new Error('API base URL must use HTTP or HTTPS.');
	}
}
