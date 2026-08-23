export type UserErrorAction = 'configure' | 'retry';

export class UserFacingError extends Error {
	constructor(
		message: string,
		readonly action: UserErrorAction,
	) {
		super(message);
		this.name = 'UserFacingError';
	}
}

export class ConfigurationError extends UserFacingError {
	constructor(message: string) {
		super(message, 'configure');
		this.name = 'ConfigurationError';
	}
}

export class ModelOutputError extends UserFacingError {
	constructor(operation: 'translation' | 'summary' | 'chat') {
		const subject = operation === 'translation'
			? '翻译'
			: operation === 'summary'
				? '论文摘要'
				: '回答';
		super(
			`模型返回的${subject}格式无效。请重试；如果持续失败，请更换相应模型。`,
			'retry',
		);
		this.name = 'ModelOutputError';
	}
}

export async function requestModel(
	requestWindow: Window,
	endpoint: string,
	init: RequestInit,
	operation: string,
): Promise<Response> {
	let response: Response;
	try {
		response = await requestWindow.fetch(endpoint, init);
	} catch (error) {
		if (error instanceof DOMException && error.name === 'AbortError') {
			throw error;
		}
		throw new UserFacingError(
			`${operation}请求无法连接到 API。请检查 API 地址和网络连接后重试。`,
			'retry',
		);
	}

	if (response.ok) {
		return response;
	}

	const providerMessage = await readProviderError(response);
	throw new UserFacingError(
		formatHttpError(operation, response.status, providerMessage),
		[400, 401, 403, 404].includes(response.status) ? 'configure' : 'retry',
	);
}

function formatHttpError(
	operation: string,
	status: number,
	providerMessage: string,
): string {
	const detail = providerMessage ? ` 服务商信息：${providerMessage}` : '';
	switch (status) {
		case 400:
			return `${operation}请求被 API 拒绝。请检查模型 ID，以及模型是否支持本次请求所需的输入和输出格式。${detail}`;
		case 401:
			return `${operation}鉴权失败。请检查 API key secret。${detail}`;
		case 403:
			return `${operation}被 API 拒绝访问。请检查 API key 权限和模型权限。${detail}`;
		case 404:
			return `${operation}找不到 API 端点或模型。请检查 API 地址和模型 ID。${detail}`;
		case 408:
			return `${operation}请求超时。请重试。${detail}`;
		case 413:
			return `${operation}请求内容超过 API 限制。请更换支持更大上下文的模型。${detail}`;
		case 429:
			return `${operation}请求过于频繁或额度不足。请稍后重试并检查账户额度。${detail}`;
		default:
			if (status >= 500) {
				return `${operation}服务暂时不可用（HTTP ${status}）。请稍后重试。${detail}`;
			}
			return `${operation}请求失败（HTTP ${status}）。${detail}`;
	}
}

async function readProviderError(response: Response): Promise<string> {
	try {
		const text = (await response.text()).trim();
		if (!text) {
			return '';
		}
		try {
			const value = JSON.parse(text) as unknown;
			if (isRecord(value) && isRecord(value.error) &&
				typeof value.error.message === 'string') {
				return limitMessage(value.error.message);
			}
			if (isRecord(value) && typeof value.message === 'string') {
				return limitMessage(value.message);
			}
		} catch {
			return limitMessage(text);
		}
	} catch {
		return '';
	}
	return '';
}

function limitMessage(value: string): string {
	const normalized = value.replace(/\s+/gu, ' ').trim();
	return normalized.length > 240 ? `${normalized.slice(0, 237)}...` : normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}
