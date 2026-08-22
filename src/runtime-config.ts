import { App, normalizePath, PluginManifest } from 'obsidian';

export interface RuntimeConfig {
	apiKey: string;
	baseUrl: string;
	modelId: string;
}

const REQUIRED_KEYS = ['API_KEY', 'BASE_URL', 'MODEL_ID'] as const;

export async function loadRuntimeConfig(
	app: App,
	manifest: PluginManifest,
): Promise<RuntimeConfig> {
	if (!manifest.dir) {
		throw new Error('Plugin directory is unavailable.');
	}

	const envPath = normalizePath(`${manifest.dir}/.env`);
	let source: string;
	try {
		source = await app.vault.adapter.read(envPath);
	} catch {
		throw new Error(`Missing ${envPath}. Create it from .env.example.`);
	}

	const values = parseEnv(source);
	for (const key of REQUIRED_KEYS) {
		if (!values[key]) {
			throw new Error(`${key} is missing from ${envPath}.`);
		}
	}

	const apiKey = values.API_KEY;
	const baseUrl = values.BASE_URL;
	const modelId = values.MODEL_ID;
	if (!apiKey || !baseUrl || !modelId) {
		throw new Error(`The runtime configuration in ${envPath} is incomplete.`);
	}

	return {
		apiKey,
		baseUrl: baseUrl.replace(/\/+$/, ''),
		modelId,
	};
}

function parseEnv(source: string): Record<string, string> {
	const result: Record<string, string> = {};

	for (const rawLine of source.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) {
			continue;
		}

		const separator = line.indexOf('=');
		if (separator <= 0) {
			continue;
		}

		const key = line.slice(0, separator).trim();
		let value = line.slice(separator + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		result[key] = value;
	}

	return result;
}
