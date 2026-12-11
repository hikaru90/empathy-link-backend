/**
 * Speech-to-text via OpenRouter's transcription API (OpenAI-compatible).
 * Default model: Qwen3 ASR (LLM_MODEL_TRANSCRIBE, e.g. qwen/qwen3-asr-1.7b).
 */

import 'dotenv/config';
import { OPENROUTER_BASE_URL, MODEL_TRANSCRIBE } from './llm.js';

export interface TranscribeOptions {
	/** Raw audio bytes, base64-encoded (no data URI prefix). */
	base64: string;
	/** Audio format without dot: 'wav' | 'mp3' | 'm4a' | 'ogg' | 'webm' | 'flac' | 'aac'. */
	format: string;
	/** Optional ISO-639-1 language hint, e.g. 'de'. */
	language?: string;
	model?: string;
}

export interface TranscribeResult {
	text: string;
	model: string;
	durationSeconds?: number;
	cost?: number;
}

export async function transcribeAudio(options: TranscribeOptions): Promise<TranscribeResult> {
	const apiKey = process.env.OPENROUTER_API_KEY;
	if (!apiKey) {
		throw new Error('OPENROUTER_API_KEY environment variable is required');
	}

	const model = options.model || MODEL_TRANSCRIBE;

	const body: Record<string, any> = {
		model,
		input_audio: {
			data: options.base64,
			format: options.format
		}
	};
	if (options.language) {
		body.language = options.language;
	}

	const response = await fetch(`${OPENROUTER_BASE_URL}/audio/transcriptions`, {
		method: 'POST',
		headers: {
			'Authorization': `Bearer ${apiKey}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify(body)
	});

	if (!response.ok) {
		const errorText = await response.text().catch(() => '');
		throw new Error(`Transcription error ${response.status}: ${errorText.slice(0, 500)}`);
	}

	const json: any = await response.json();
	return {
		text: json?.text || '',
		model,
		durationSeconds: json?.duration,
		cost: json?.usage?.cost
	};
}
