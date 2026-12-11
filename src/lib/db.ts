/**
 * Database client singleton
 */

import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '../../drizzle/schema.js';
import 'dotenv/config';

// Initialize database connection
const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) {
	throw new Error('DATABASE_URL environment variable is required');
}

export const pool = new Pool({ connectionString: dbUrl });

// Apache AGE (graph extension) requires `LOAD 'age'` per session before any
// Cypher can run. Do it on every pooled connection - but only when the
// extension is available, so a plain Postgres without AGE keeps working.
pool.on('connect', (client) => {
	client
		.query("SELECT 1 FROM pg_available_extensions WHERE name = 'age'")
		.then((r) => (r.rows.length > 0 ? client.query("LOAD 'age'") : null))
		.catch(() => {
			// Non-fatal: graph queries will surface a clear error if AGE is unusable
		});
});

export const db = drizzle(pool, { schema });
