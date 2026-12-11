/**
 * Re-embed all rows of the `memories` and `nvc_knowledge` tables with the
 * current embeddings provider (Qwen). Vectors from the old Gemini model are
 * not comparable with the new ones, so run this once after switching providers.
 *
 * Run with: npx tsx scripts/reembed-embeddings.ts [--dry-run]
 *   --dry-run: only count rows, no API calls, no writes.
 */

import 'dotenv/config';
import { db } from '../src/lib/db.js';
import { generateEmbeddings, getEmbeddingModel, getEmbeddingDimensions } from '../src/lib/embeddings.js';
import { sql } from 'drizzle-orm';

const PAGE_SIZE = 100; // rows fetched per DB page
const BATCH_SIZE = 10; // provider accepts at most 10 input texts per request
const PROGRESS_EVERY = 25; // log progress every 25 rows
const DRY_RUN = process.argv.includes('--dry-run');

type TargetTable = 'memories' | 'nvc_knowledge';

interface TableStats {
	table: string;
	updated: number;
	failed: number;
	model: string;
	dimensions: number;
}

function rowsOf(result: unknown): any[] {
	return Array.isArray(result) ? result : ((result as any)?.rows || []);
}

async function countRows(table: TargetTable): Promise<number> {
	const result = await db.execute(sql`SELECT COUNT(*)::int AS total FROM ${sql.identifier(table)}`);
	return Number(rowsOf(result)[0]?.total || 0);
}

async function reembedTable(
	table: TargetTable,
	buildText: (row: any) => string
): Promise<TableStats> {
	const stats: TableStats = {
		table,
		updated: 0,
		failed: 0,
		model: getEmbeddingModel(),
		dimensions: getEmbeddingDimensions()
	};
	const total = await countRows(table);
	console.log(`\n📦 Re-embedding ${table}: ${total} rows`);

	let processed = 0;
	let offset = 0;

	while (true) {
		const pageSelect = table === 'memories'
			? sql`SELECT id, key, value FROM memories ORDER BY created ASC, id ASC LIMIT ${PAGE_SIZE} OFFSET ${offset}`
			: sql`SELECT id, title, content FROM nvc_knowledge ORDER BY created ASC, id ASC LIMIT ${PAGE_SIZE} OFFSET ${offset}`;
		const rows = rowsOf(await db.execute(pageSelect));
		if (rows.length === 0) break;

		for (let i = 0; i < rows.length; i += BATCH_SIZE) {
			const batch = rows.slice(i, i + BATCH_SIZE);

			// Embed the batch (generateEmbeddings splits into requests of 10 internally)
			let vectors: number[][];
			try {
				vectors = await generateEmbeddings(batch.map(buildText));
			} catch (error) {
				console.error(`❌ Embedding batch failed for ${table}, skipping ${batch.length} rows:`, error);
				stats.failed += batch.length;
				processed += batch.length;
				continue;
			}

			// Update each row individually so one bad row doesn't skip the rest
			for (let j = 0; j < batch.length; j++) {
				const row = batch[j];
				const vectorLiteral = JSON.stringify(vectors[j]);
				try {
					if (table === 'memories') {
						await db.execute(sql`
							UPDATE memories
							SET embedding = ${vectorLiteral}::vector, updated = NOW()
							WHERE id = ${row.id}::uuid
						`);
					} else {
						await db.execute(sql`
							UPDATE nvc_knowledge
							SET embedding = ${vectorLiteral}::vector, updated = NOW()
							WHERE id = ${row.id}::uuid
						`);
					}
					stats.updated++;
				} catch (error) {
					console.error(`❌ Failed to update ${table} row ${row.id}:`, error);
					stats.failed++;
				}
			}

			const previous = processed;
			processed += batch.length;
			if (Math.floor(processed / PROGRESS_EVERY) > Math.floor(previous / PROGRESS_EVERY)) {
				console.log(`⏳ ${table}: ${processed}/${total} rows processed (${stats.updated} updated, ${stats.failed} failed)`);
			}
		}

		offset += rows.length;
	}

	console.log(`⏳ ${table}: ${processed}/${total} rows processed (${stats.updated} updated, ${stats.failed} failed)`);
	return stats;
}

async function main(): Promise<number> {
	console.log(`🔄 Re-embedding embeddings with model ${getEmbeddingModel()} (${getEmbeddingDimensions()} dims)${DRY_RUN ? ' [dry run]' : ''}`);

	if (DRY_RUN) {
		for (const table of ['memories', 'nvc_knowledge'] as const) {
			const rows = await countRows(table);
			console.log(JSON.stringify({ table, rows, dryRun: true }));
		}
		console.log('✅ Dry run complete - no embeddings generated, nothing written');
		return 0;
	}

	const summaries: TableStats[] = [];
	summaries.push(await reembedTable('memories', (row) => `${row.key ? row.key + ': ' : ''}${row.value}`));
	summaries.push(await reembedTable('nvc_knowledge', (row) => `${row.title}: ${row.content}`));

	console.log('\n📊 Summary:');
	for (const stats of summaries) {
		console.log(JSON.stringify(stats));
	}

	return summaries.reduce((acc, s) => acc + s.failed, 0);
}

main()
	.then((failed) => {
		if (failed > 0) {
			console.error(`⚠️ Completed with ${failed} failed rows`);
		}
		process.exit(failed > 0 ? 1 : 0);
	})
	.catch((error) => {
		console.error('❌ Re-embedding failed:', error);
		process.exit(1);
	});
