/**
 * Qwen3 embeddings via OpenRouter's OpenAI-compatible /embeddings endpoint.
 * Dimensions default to 768 to match the existing pgvector columns. Vectors from a
 * different model are not comparable with old ones, so run
 * scripts/reembed-embeddings.ts once after switching models.
 *
 * Env: OPENROUTER_API_KEY, EMBEDDINGS_MODEL (default qwen/qwen3-embedding-8b),
 *      EMBEDDINGS_DIMENSIONS (default 768)
 */

import { OPENROUTER_BASE_URL, getApiKey } from './llm.js';

const EMBEDDINGS_MODEL = process.env.EMBEDDINGS_MODEL || 'qwen/qwen3-embedding-8b';
const EMBEDDINGS_DIMENSIONS = Number(process.env.EMBEDDINGS_DIMENSIONS || 768);
const EMBEDDINGS_BATCH_SIZE = 10;

export function getEmbeddingModel(): string {
	return EMBEDDINGS_MODEL;
}

export function getEmbeddingDimensions(): number {
	return EMBEDDINGS_DIMENSIONS;
}

async function embedBatch(texts: string[]): Promise<number[][]> {
	const response = await fetch(`${OPENROUTER_BASE_URL}/embeddings`, {
		method: 'POST',
		headers: {
			'Authorization': `Bearer ${getApiKey()}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({
			model: EMBEDDINGS_MODEL,
			input: texts,
			dimensions: EMBEDDINGS_DIMENSIONS,
			encoding_format: 'float'
		})
	});

	if (!response.ok) {
		const errorText = await response.text().catch(() => '');
		throw new Error(`Embeddings error ${response.status}: ${errorText.slice(0, 500)}`);
	}

	const json: any = await response.json();
	const data = json?.data;
	if (!Array.isArray(data) || data.length !== texts.length) {
		throw new Error('Embeddings response did not return the expected number of vectors');
	}

	return data
		.slice()
		.sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0))
		.map((d: any) => {
			if (!Array.isArray(d.embedding)) {
				throw new Error('Embeddings response missing embedding values');
			}
			return d.embedding as number[];
		});
}

/** Generate a single embedding vector (Qwen, `EMBEDDINGS_DIMENSIONS` dims). */
export async function generateEmbedding(text: string): Promise<number[]> {
	const vectors = await generateEmbeddings([text]);
	return vectors[0];
}

/** Generate embeddings for many texts, batching to respect provider limits. */
export async function generateEmbeddings(texts: string[]): Promise<number[][]> {
	if (texts.length === 0) return [];

	const all: number[][] = [];
	for (let i = 0; i < texts.length; i += EMBEDDINGS_BATCH_SIZE) {
		const batch = texts.slice(i, i + EMBEDDINGS_BATCH_SIZE);
		const vectors = await embedBatch(batch);
		all.push(...vectors);
	}
	return all;
}
