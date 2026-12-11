/**
 * Speech-to-text route
 * POST /api/ai/transcribe
 * multipart/form-data: 'audio' (File), optional 'language' (string), optional 'format' (string)
 * Backed by Qwen ASR via OpenRouter (see src/lib/transcribe.ts).
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import { transcribeAudio } from '../lib/transcribe.js';
import type { Env } from '../types/hono.js';

const app = new Hono<Env>();

const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_BODY_BYTES = 26 * 1024 * 1024; // 26 MB early guard (body includes multipart overhead)

const ALLOWED_FORMATS = new Set(['wav', 'mp3', 'm4a', 'ogg', 'webm', 'flac', 'aac']);

function asString(value: unknown): string | undefined {
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

// POST /api/ai/transcribe
app.post('/transcribe', async (c: Context<Env>) => {
	const user = c.get('user');
	if (!user) {
		return c.json({ error: 'Unauthorized' }, 401);
	}

	// Reject obviously oversized bodies early, before parsing multipart data
	const contentLength = Number(c.req.header('content-length') || 0);
	if (contentLength > MAX_BODY_BYTES) {
		return c.json({ error: 'Audio file too large. Maximum size is 25 MB.' }, 413);
	}

	try {
		const body = await c.req.parseBody();
		const file = body['audio'];

		if (!(file instanceof File)) {
			return c.json({ error: 'Missing audio file. Send multipart/form-data with an "audio" field.' }, 400);
		}

		if (file.size > MAX_FILE_BYTES) {
			return c.json({ error: 'Audio file too large. Maximum size is 25 MB.' }, 413);
		}

		// Format: explicit 'format' field takes precedence, otherwise derive from filename extension
		const fileName = typeof file.name === 'string' ? file.name : '';
		const format = (asString(body['format']) || fileName.split('.').pop() || '')
			.toLowerCase()
			.replace(/^\./, '');

		if (!ALLOWED_FORMATS.has(format)) {
			return c.json({ error: 'Unsupported audio format. Allowed: wav, mp3, m4a, ogg, webm, flac, aac.' }, 400);
		}

		// Upstream expects 'mp4' for m4a audio
		const upstreamFormat = format === 'm4a' ? 'mp4' : format;
		const language = asString(body['language']);

		const base64 = Buffer.from(await file.arrayBuffer()).toString('base64');

		const result = await transcribeAudio({
			base64,
			format: upstreamFormat,
			language: language || 'de'
		});

		return c.json({ text: result.text, model: result.model, duration: result.durationSeconds });
	} catch (error) {
		// Never log audio content — only the error message
		console.error('Transcription failed:', error instanceof Error ? error.message : error);
		return c.json({ error: 'Transcription failed' }, 502);
	}
});

export default app;
