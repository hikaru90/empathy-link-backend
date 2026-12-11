/**
 * OpenRouter LLM client (OpenAI-compatible chat completions).
 * All chat/analysis calls go through here. Models are configurable via env:
 *   LLM_MODEL_CHAT       - main coach chat, chat analysis, blind spots (default: deepseek/deepseek-v4.1-flash)
 *   LLM_MODEL_FAST       - extraction/classification/router tasks (default: deepseek/deepseek-v4.1-flash)
 *   LLM_MODEL_TRANSCRIBE - speech-to-text (default: qwen/qwen3-asr-1.7b)
 */

import 'dotenv/config';
import { PostHog } from 'posthog-node';
import { trackTokenUsage } from './token-usage.js';

export const OPENROUTER_BASE_URL = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '');

export const MODEL_CHAT = process.env.LLM_MODEL_CHAT || 'deepseek/deepseek-v4.1-flash';
export const MODEL_FAST = process.env.LLM_MODEL_FAST || 'deepseek/deepseek-v4.1-flash';
export const MODEL_TRANSCRIBE = process.env.LLM_MODEL_TRANSCRIBE || 'qwen/qwen3-asr-1.7b';

export interface ChatMessage {
	role: 'system' | 'user' | 'assistant';
	content: string;
}

export interface JsonSchemaDef {
	name: string;
	/** JSON Schema object. Use lowercase types ('string', 'number', ...). Root must be an object. */
	schema: Record<string, any>;
	strict?: boolean;
}

export interface ChatCompleteOptions {
	messages: ChatMessage[];
	model?: string;
	temperature?: number;
	maxTokens?: number;
	jsonSchema?: JsonSchemaDef;
	userId?: string;
	chatId?: string;
	/** Token-usage context label, e.g. 'chat_message', 'safety_check'. */
	context?: string;
	posthogProperties?: Record<string, unknown>;
	maxRetries?: number;
}

export interface ChatCompleteResult {
	text: string;
	model: string;
	inputTokens: number;
	outputTokens: number;
}

// Lazy-initialized so env is loaded (e.g. dotenv) before we read POSTHOG_API_KEY
let posthogClient: PostHog | null = null;

function getPosthogClient(): PostHog | null {
	if (posthogClient === null && process.env.POSTHOG_API_KEY) {
		posthogClient = new PostHog(
			process.env.POSTHOG_API_KEY,
			{ host: process.env.POSTHOG_HOST || 'https://eu.i.posthog.com' }
		);
	}
	return posthogClient;
}

/** Use this in other modules to only add analytics when PostHog is enabled. */
export function isPostHogEnabled(): boolean {
	return !!getPosthogClient();
}

export function getApiKey(): string {
	const apiKey = process.env.OPENROUTER_API_KEY;
	if (!apiKey) {
		throw new Error('OPENROUTER_API_KEY environment variable is required');
	}
	return apiKey;
}

function buildBody(options: ChatCompleteOptions, model: string): Record<string, any> {
	const body: Record<string, any> = {
		model,
		messages: options.messages,
		usage: { include: true }
	};
	if (options.temperature !== undefined) body.temperature = options.temperature;
	if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;
	if (options.jsonSchema) {
		body.response_format = {
			type: 'json_schema',
			json_schema: {
				name: options.jsonSchema.name,
				strict: options.jsonSchema.strict ?? false,
				schema: options.jsonSchema.schema
			}
		};
	}
	return body;
}

function isRetryableStatus(status: number): boolean {
	return status === 408 || status === 409 || status === 429 || status >= 500;
}

export async function chatComplete(options: ChatCompleteOptions): Promise<ChatCompleteResult> {
	const model = options.model || MODEL_FAST;
	const maxRetries = options.maxRetries ?? 2;
	const apiKey = getApiKey();

	let lastError: Error | null = null;

	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		try {
			const response = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
				method: 'POST',
				headers: {
					'Authorization': `Bearer ${apiKey}`,
					'Content-Type': 'application/json',
					'HTTP-Referer': process.env.BETTER_AUTH_URL || 'https://empathy-link.app',
					'X-Title': 'pause'
				},
				body: JSON.stringify(buildBody(options, model))
			});

			if (!response.ok) {
				const errorText = await response.text().catch(() => '');
				let message = `OpenRouter error ${response.status}`;
				try {
					const parsed = JSON.parse(errorText);
					message += `: ${parsed?.error?.message || errorText}`;
				} catch {
					if (errorText) message += `: ${errorText.slice(0, 500)}`;
				}
				const error = new Error(message) as Error & { status?: number };
				error.status = response.status;
				throw error;
			}

			const json: any = await response.json();
			const text: string = json?.choices?.[0]?.message?.content || '';
			const usage = json?.usage || {};
			const inputTokens = Number(usage.prompt_tokens || 0);
			const outputTokens = Number(usage.completion_tokens || 0);

			if (options.context) {
				await trackTokenUsage({
					userId: options.userId,
					chatId: options.chatId,
					context: options.context,
					model,
					inputTokens,
					outputTokens
				});
			}

			const phClient = getPosthogClient();
			if (phClient) {
				phClient.capture({
					distinctId: options.userId || 'anonymous',
					event: 'ai_completion',
					properties: {
						$ai_model: model,
						$ai_input_tokens: inputTokens,
						$ai_output_tokens: outputTokens,
						chat_id: options.chatId,
						context: options.context,
						...(options.posthogProperties || {})
					}
				});
			}

			return { text, model, inputTokens, outputTokens };
		} catch (error) {
			lastError = error instanceof Error ? error : new Error(String(error));
			const status = (error as any)?.status;
			const retriable = status === undefined || isRetryableStatus(status);
			if (attempt < maxRetries && retriable) {
				const delay = Math.pow(2, attempt) * 1000;
				console.warn(`LLM call failed (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${delay}ms:`, lastError.message);
				await new Promise(resolve => setTimeout(resolve, delay));
			} else {
				break;
			}
		}
	}

	throw lastError || new Error('LLM call failed');
}

/**
 * Extract a JSON value from a raw model response, tolerating markdown fences
 * and stray prose around the actual JSON.
 */
export function parseJsonLoose<T = any>(raw: string): T {
	let text = (raw || '').trim();
	if (text.startsWith('```json')) {
		text = text.replace(/^```json\s*/, '').replace(/\s*```$/, '').trim();
	} else if (text.startsWith('```')) {
		text = text.replace(/^```\s*/, '').replace(/\s*```$/, '').trim();
	}

	try {
		return JSON.parse(text) as T;
	} catch {
		// Fall back to slicing from the first brace/bracket to the matching last one
		const objStart = text.indexOf('{');
		const objEnd = text.lastIndexOf('}');
		if (objStart !== -1 && objEnd > objStart) {
			return JSON.parse(text.slice(objStart, objEnd + 1)) as T;
		}
		const arrStart = text.indexOf('[');
		const arrEnd = text.lastIndexOf(']');
		if (arrStart !== -1 && arrEnd > arrStart) {
			return JSON.parse(text.slice(arrStart, arrEnd + 1)) as T;
		}
		throw new Error('Failed to parse JSON from LLM response');
	}
}

/**
 * Chat completion that parses the response as JSON (with response_format json_schema
 * plus lenient post-parsing for providers that ignore it).
 */
export async function chatCompleteJson<T = any>(
	options: ChatCompleteOptions & { jsonSchema: JsonSchemaDef }
): Promise<T> {
	const result = await chatComplete(options);
	return parseJsonLoose<T>(result.text);
}
