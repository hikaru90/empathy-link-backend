/**
 * One-time Apache AGE setup for the Empathy Link graph.
 *
 * Run against the backend database AFTER pointing it at a Postgres image that
 * ships the AGE extension (see docs/AGE-SETUP.md):
 *
 *   npx tsx scripts/setup-age.ts
 *
 * Idempotent - safe to run again. Creates:
 *   - the `age` extension (needs superuser / rds_superuser the first time)
 *   - the graph (AGE_GRAPH_NAME, default: empathy_link)
 *   - vertex labels Person/Need/Memory, edge labels ABOUT/EXPRESSES/LINK
 *   - unique id indexes on each label table
 */

import 'dotenv/config';
import pg from 'pg';

const GRAPH_NAME = (process.env.AGE_GRAPH_NAME || 'empathy_link').replace(/'/g, '');

async function main() {
	const dbUrl = process.env.DATABASE_URL;
	if (!dbUrl) throw new Error('DATABASE_URL environment variable is required');

	const client = new pg.Client({ connectionString: dbUrl });
	await client.connect();

	try {
		// 1. Extension (requires superuser the first time)
		try {
			await client.query('CREATE EXTENSION IF NOT EXISTS age');
			console.log('✅ Extension `age` created (or already present)');
		} catch (err: any) {
			const installed = await client.query(`SELECT 1 FROM pg_extension WHERE extname = 'age'`);
			if (installed.rows.length === 0) {
				throw new Error(
					`Cannot create extension \`age\`: ${err.message}\n` +
						'→ The Postgres server must run an AGE-enabled image AND the connecting role needs superuser. See docs/AGE-SETUP.md'
				);
			}
			console.log('ℹ️ Extension `age` already installed');
		}

		// 2. Per-session requirements for Cypher
		await client.query("LOAD 'age'");
		await client.query('SET search_path = ag_catalog, "$user", public');

		// 3. Graph
		const graphs = await client.query(`SELECT 1 FROM ag_catalog.ag_graph WHERE name = '${GRAPH_NAME}'`);
		if (graphs.rows.length === 0) {
			await client.query(`SELECT ag_catalog.create_graph('${GRAPH_NAME}')`);
			console.log(`✅ Graph '${GRAPH_NAME}' created`);
		} else {
			console.log(`ℹ️ Graph '${GRAPH_NAME}' already exists`);
		}

		// 4. Labels
		const labels: Array<['v' | 'e', string]> = [
			['v', 'Person'],
			['v', 'Need'],
			['v', 'Memory'],
			['e', 'ABOUT'],
			['e', 'EXPRESSES'],
			['e', 'LINK']
		];
		for (const [kind, name] of labels) {
			const fn = kind === 'v' ? 'create_vlabel' : 'create_elabel';
			try {
				await client.query(`SELECT ag_catalog.${fn}('${GRAPH_NAME}', '${name}')`);
				console.log(`✅ Label ${kind === 'v' ? ':' : '[:'}${name}${kind === 'v' ? '' : ']'} created`);
			} catch (err: any) {
				if (/already exists/i.test(err.message)) {
					console.log(`ℹ️ Label ${name} already exists`);
				} else {
					throw err;
				}
			}
		}

		// 5. Unique id indexes on the label tables
		for (const label of ['Person', 'Need', 'Memory']) {
			try {
				await client.query(
					`CREATE UNIQUE INDEX IF NOT EXISTS ${label.toLowerCase()}_id_idx ON ${GRAPH_NAME}."${label}" ((properties->>'id'))`
				);
			} catch (err: any) {
				console.warn(`⚠️ Index on ${label} failed (non-fatal): ${err.message}`);
			}
		}

		// 6. Smoke test
		const smoke = await client.query(
			`SELECT v FROM ag_catalog.cypher('${GRAPH_NAME}', $g$ RETURN true $g$) AS (v ag_catalog.agtype)`
		);
		if (String(smoke.rows[0]?.v) !== 'true') {
			throw new Error('Smoke query returned unexpected result: ' + JSON.stringify(smoke.rows));
		}
		console.log('✅ Cypher smoke test passed (RETURN true)');

		console.log('\nNext steps:');
		console.log('  1. npx drizzle-kit push            # creates the new `people` table');
		console.log('  2. npx tsx scripts/backfill-graph.ts --execute   # backfill people + graph from existing memories');
	} finally {
		await client.end();
	}
}

main().catch((err) => {
	console.error('❌ AGE setup failed:', err.message);
	process.exit(1);
});
