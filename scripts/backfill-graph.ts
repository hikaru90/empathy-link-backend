/**
 * One-shot backfill: builds the people/relationship graph (Apache AGE) from
 * EXISTING memories. The relational tables stay the source of truth; this
 * script creates the missing `people` rows and mirrors everything into the
 * graph as (:Person), (:Need), (:Memory) vertices plus ABOUT/EXPRESSES edges.
 *
 * Writes performed (only with --execute, all idempotent via MERGE / skip-if-exists):
 *   - (:Need) vertex for every `needs` row
 *   - `people` row + (:Person) vertex per canonicalized person cluster per user
 *     (skipped when a people row with the same user_id + case-insensitive
 *     canonical_name already exists - its vertex is still ensured)
 *   - (:Memory) vertex for EVERY memory
 *   - (Memory)-[:ABOUT]->(Person) for memories with a resolvable person
 *   - (Memory)-[:EXPRESSES]->(Need) from the memory's chat analysis needs
 *     (case-insensitive nameDE match, comma-split variants like
 *     "Wertschätzung, Würdigung" all map to the same need)
 *
 * Run with: npx tsx scripts/backfill-graph.ts [--execute]
 *   (no flag): DRY RUN - performs all reads and LLM calls, writes nothing,
 *              prints what would be written.
 *   --execute: performs the writes listed above.
 */

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { pool } from '../src/lib/db.js';
import {
	cypher,
	ensureGraphSchema,
	isAgeAvailable,
	linkMemoryToNeed,
	linkMemoryToPerson,
	upsertNeedVertex,
	upsertPersonVertex
} from '../src/lib/graph.js';
import { generateEmbedding } from '../src/lib/embeddings.js';
import { chatCompleteJson, MODEL_FAST } from '../src/lib/llm.js';

const EXECUTE = process.argv.includes('--execute');
const PROGRESS_EVERY = 25; // log progress every 25 memories

const VALID_ROLES = new Set(['partner', 'family', 'friend', 'work', 'authority', 'other']);

interface MemoryRow {
	id: string;
	user_id: string;
	person_name: string | null;
	value: string;
	key: string | null;
	chat_id: string | null;
}

/** A canonical person cluster for one user (LLM-merged or fallback). */
interface PersonCluster {
	canonicalName: string;
	relationshipType: string;
	aliases: string[];
	/** Normalized canonicalName + alias keys, for variant -> cluster lookup. */
	variantKeys: Set<string>;
	/** people row id: resolved from an existing row or set after insert. */
	id: string | null;
	/** True when a people row with this canonical name already existed. */
	existing: boolean;
}

const summary = {
	users: 0,
	peopleCreated: 0,
	peopleSkipped: 0,
	memoryVertices: 0,
	aboutEdges: 0,
	expressEdges: 0,
	llmCalls: 0,
	failed: 0,
	dryRun: !EXECUTE
};

/** Normalize a person/need name for clustering: trim, lowercase, strip punctuation. */
function normalizeName(name: string): string {
	return String(name || '')
		.trim()
		.toLowerCase()
		.replace(/[.,;:!?"'`´()\[\]{}]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
}

/** Escape a value for inlining into a Cypher literal (mirrors graph.ts esc()). */
function esc(v: string): string {
	return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

interface LlmPerson {
	canonicalName: string;
	relationshipType: string;
	aliases: string[];
}

const PERSON_RESOLUTION_SCHEMA = {
	name: 'person_resolution',
	strict: false,
	schema: {
		type: 'object',
		properties: {
			people: {
				type: 'array',
				items: {
					type: 'object',
					properties: {
						canonicalName: { type: 'string' },
						relationshipType: {
							type: 'string',
							enum: ['partner', 'family', 'friend', 'work', 'authority', 'other']
						},
						aliases: { type: 'array', items: { type: 'string' } }
					},
					required: ['canonicalName', 'relationshipType', 'aliases']
				}
			}
		},
		required: ['people']
	}
};

/**
 * ONE LLM call per user: merge name variants that refer to the same person.
 * Returns [] on failure - callers fall back to one person per variant.
 */
async function canonicalizePeople(userId: string, variants: string[]): Promise<LlmPerson[]> {
	try {
		const result = await chatCompleteJson<{ people?: LlmPerson[] }>({
			model: MODEL_FAST,
			temperature: 0.2,
			userId,
			context: 'backfill_person_resolution',
			messages: [
				{
					role: 'system',
					content:
						'Du gruppierst Namensvarianten zu Personen für eine Beziehungs-Karte (NVC-Empathie-App, deutscher Kontext).\n' +
						'Eingabe: eine JSON-Liste von Namensvarianten, die ein Nutzer für Personen in seinen Erinnerungen verwendet hat.\n' +
						'Aufgabe: Führe Varianten zusammen, die sich offensichtlich auf dieselbe Person beziehen ' +
						'(z.B. "Lisa", "lisa", "meine Freundin Lisa" sind EINE Person).\n' +
						'Für jede Person:\n' +
						'- canonicalName: der kürzeste, gebräuchliche Eigenname (z.B. "Lisa", nicht "meine Freundin Lisa").\n' +
						'- relationshipType: schätze die Beziehung aus den Namen. Genau einer von: ' +
						'partner (Freund/in, Partner/in, Ehemann/-frau), family (Mama, Papa, Bruder, Schwester, Oma), ' +
						'friend (Freund/in mit Name), work (Chef/in, Kolleg/in, Kund/in), authority (Lehrer/in, Arzt/Ärztin, Behörde), ' +
						'other (nicht erkennbar).\n' +
						'- aliases: ALLE anderen Varianten derselben Person, in der Original-Schreibweise der Eingabe.\n' +
						'Regeln:\n' +
						'- Jede Eingabe-Variante muss genau einer Person zugeordnet sein (canonicalName oder aliases).\n' +
						'- Verschiedene Namen (z.B. "Anna" und "Herr Müller") sind verschiedene Personen.\n' +
						'- Antworte ausschließlich als JSON gemäß dem Schema.'
				},
				{
					role: 'user',
					content: `Namensvarianten:\n${JSON.stringify(variants)}`
				}
			],
			jsonSchema: PERSON_RESOLUTION_SCHEMA
		});
		const people = Array.isArray(result?.people) ? result.people : [];
		return people
			.filter((p) => p && typeof p.canonicalName === 'string' && p.canonicalName.trim())
			.map((p) => ({
				canonicalName: p.canonicalName.trim(),
				relationshipType: VALID_ROLES.has(p.relationshipType) ? p.relationshipType : 'other',
				aliases: Array.isArray(p.aliases) ? p.aliases.filter((a) => typeof a === 'string') : []
			}));
	} catch (err) {
		console.warn(`⚠️ Person canonicalization failed for user ${userId}, falling back to one person per variant:`, err);
		return [];
	}
}

/**
 * Build canonical person clusters for one user from the LLM output.
 * Every input variant is guaranteed to end up in exactly one cluster:
 * variants the LLM dropped become their own person ('other').
 */
function buildClusters(userId: string, variants: string[], llmPeople: LlmPerson[]): PersonCluster[] {
	if (llmPeople.length === 0) {
		// LLM failure fallback: one person per variant
		return variants.map((v) => ({
			canonicalName: v,
			relationshipType: 'other',
			aliases: [],
			variantKeys: new Set([normalizeName(v)]),
			id: null,
			existing: false
		}));
	}

	const groups: PersonCluster[] = [];
	const keyToGroup = new Map<string, PersonCluster>();
	const register = (cluster: PersonCluster, key: string) => {
		const nk = normalizeName(key);
		if (nk && !keyToGroup.has(nk)) keyToGroup.set(nk, cluster);
	};

	for (const p of llmPeople) {
		const cluster: PersonCluster = {
			canonicalName: p.canonicalName,
			relationshipType: VALID_ROLES.has(p.relationshipType) ? p.relationshipType : 'other',
			aliases: [],
			variantKeys: new Set(),
			id: null,
			existing: false
		};
		cluster.variantKeys.add(normalizeName(cluster.canonicalName));
		register(cluster, cluster.canonicalName);
		for (const alias of p.aliases) {
			const ak = normalizeName(alias);
			if (ak && !cluster.variantKeys.has(ak)) {
				cluster.variantKeys.add(ak);
				register(cluster, alias);
			}
		}
		groups.push(cluster);
	}

	// Assign every input variant to a group; unmatched variants become own persons
	for (const v of variants) {
		const vk = normalizeName(v);
		const group = keyToGroup.get(vk);
		if (group) {
			if (normalizeName(group.canonicalName) !== vk && !group.aliases.some((a) => normalizeName(a) === vk)) {
				group.aliases.push(v); // keep the user's original casing
			}
		} else {
			const own: PersonCluster = {
				canonicalName: v,
				relationshipType: 'other',
				aliases: [],
				variantKeys: new Set([vk]),
				id: null,
				existing: false
			};
			keyToGroup.set(vk, own);
			groups.push(own);
		}
	}

	// Drop LLM groups no input variant maps to (hallucinated people)
	return groups.filter((g) => variants.some((v) => g.variantKeys.has(normalizeName(v))));
}

/** Upsert every needs row as a :Need vertex (execute) or count it (dry run). */
async function backfillNeedVertices(): Promise<void> {
	const result = await pool.query(`SELECT id, name_de FROM needs ORDER BY sort`);
	const rows: Array<{ id: string; name_de: string }> = result.rows || [];
	console.log(`🔢 needs: ${rows.length} rows`);
	if (!EXECUTE) {
		console.log(`🖍  [dry] would upsert ${rows.length} :Need vertices`);
		return;
	}
	let failed = 0;
	for (const row of rows) {
		try {
			await upsertNeedVertex(row.id, row.name_de);
		} catch (err) {
			failed++;
			summary.failed++;
			console.error(`❌ Need vertex failed for ${row.id} (${row.name_de}):`, err);
		}
	}
	console.log(`✅ :Need vertices upserted (${rows.length - failed} ok, ${failed} failed)`);
}

/** Normalized nameDE (incl. comma-split variants) -> need id. */
async function buildNeedsLookup(): Promise<Map<string, string>> {
	const result = await pool.query(`SELECT id, name_de FROM needs`);
	const lookup = new Map<string, string>();
	for (const row of result.rows || []) {
		for (const part of String(row.name_de || '').split(',')) {
			const key = normalizeName(part);
			if (key && !lookup.has(key)) lookup.set(key, row.id);
		}
	}
	return lookup;
}

/** chat_id -> string[] of need names from that chat's analyses (last wins). */
async function loadAnalysesByChat(userId: string): Promise<Map<string, string[]>> {
	const result = await pool.query(
		`SELECT chat_id, needs FROM analyses WHERE user_id = $1 AND chat_id IS NOT NULL AND needs IS NOT NULL ORDER BY created`,
		[userId]
	);
	const byChat = new Map<string, string[]>();
	for (const row of result.rows || []) {
		try {
			const parsed = JSON.parse(row.needs);
			if (Array.isArray(parsed)) {
				byChat.set(row.chat_id, parsed.filter((n: unknown): n is string => typeof n === 'string'));
			}
		} catch {
			// malformed needs JSON - skip this analysis
		}
	}
	return byChat;
}

async function processUser(
	userId: string,
	userMemories: MemoryRow[],
	needsLookup: Map<string, string>,
	total: number,
	progress: { processed: number }
): Promise<void> {
	summary.users++;

	// Step 4: cluster memories by normalized person_name, collect distinct variants
	const variantMap = new Map<string, string>(); // normalized -> original (first seen)
	for (const m of userMemories) {
		const name = (m.person_name || '').trim();
		if (!name) continue;
		const nk = normalizeName(name);
		if (nk && !variantMap.has(nk)) variantMap.set(nk, name);
	}
	const variants = [...variantMap.values()];

	// Step 5: ONE LLM call per user with >=1 variant
	let clusters: PersonCluster[] = [];
	if (variants.length > 0) {
		summary.llmCalls++;
		// Empty llmPeople (LLM failure, already logged) -> fallback inside buildClusters
		clusters = buildClusters(userId, variants, await canonicalizePeople(userId, variants));
	}

	// Step 6: resolve clusters against existing people rows; insert missing ones
	const existing = await pool.query(`SELECT id, canonical_name FROM people WHERE user_id = $1`, [userId]);
	const existingByName = new Map<string, string>();
	for (const row of existing.rows || []) {
		existingByName.set(String(row.canonical_name || '').trim().toLowerCase(), row.id);
	}

	for (const cluster of clusters) {
		const existingId = existingByName.get(cluster.canonicalName.toLowerCase());
		if (existingId) {
			cluster.id = existingId;
			cluster.existing = true;
			summary.peopleSkipped++;
			// Ensure the graph mirror exists too, otherwise ABOUT edges below would no-op
			if (EXECUTE) {
				try {
					await upsertPersonVertex({ id: cluster.id, name: cluster.canonicalName, role: cluster.relationshipType });
				} catch (err) {
					summary.failed++;
					console.error(`❌ Person vertex failed for existing person ${cluster.id} (${cluster.canonicalName}):`, err);
				}
			}
			continue;
		}
		if (EXECUTE) {
			try {
				const id = randomUUID();
				const embedding = await generateEmbedding(`${cluster.canonicalName}: ${cluster.relationshipType}`);
				await pool.query(
					`INSERT INTO people (id, user_id, canonical_name, aliases, relationship_type, status, embedding)
					 VALUES ($1::uuid, $2, $3, $4::text[], $5, 'active', $6::vector)`,
					[id, userId, cluster.canonicalName, cluster.aliases.length > 0 ? cluster.aliases : null, cluster.relationshipType, JSON.stringify(embedding)]
				);
				cluster.id = id;
				summary.peopleCreated++;
				await upsertPersonVertex({ id: cluster.id, name: cluster.canonicalName, role: cluster.relationshipType });
			} catch (err) {
				summary.failed++;
				console.error(`❌ People row/vertex failed for "${cluster.canonicalName}" (user ${userId}):`, err);
			}
		} else {
			summary.peopleCreated++; // would be created
		}
	}

	if (!EXECUTE && clusters.length > 0) {
		console.log(`🖍  [dry] user ${userId}: ${clusters.length} people from ${variants.length} name variants:`);
		for (const c of clusters) {
			console.log(
				`   - "${c.canonicalName}" (${c.relationshipType})` +
					(c.aliases.length > 0 ? ` aliases: ${c.aliases.join(', ')}` : '') +
					(c.existing ? ' [exists - skip]' : '')
			);
		}
	}

	// variant -> cluster for memory resolution (every non-empty person_name is in here)
	const variantToCluster = new Map<string, PersonCluster>();
	for (const cluster of clusters) {
		for (const key of cluster.variantKeys) variantToCluster.set(key, cluster);
	}

	// Step 7: Memory vertices + ABOUT edges for EVERY memory of this user
	for (const m of userMemories) {
		progress.processed++;
		if (progress.processed % PROGRESS_EVERY === 0) {
			console.log(`⏳ memories: ${progress.processed}/${total} processed (${summary.failed} failed)`);
		}
		const cluster = (m.person_name || '').trim() ? variantToCluster.get(normalizeName(m.person_name || '')) : undefined;
		if (!EXECUTE) {
			summary.memoryVertices++;
			if (cluster) summary.aboutEdges++;
			continue;
		}
		try {
			if (cluster?.id) {
				// MERGE (m:Memory {id}) WITH m MATCH (p:Person {id}) MERGE (m)-[:ABOUT]->(p)
				await linkMemoryToPerson(m.id, cluster.id);
				summary.memoryVertices++;
				summary.aboutEdges++;
			} else {
				await cypher(`MERGE (m:Memory {id: ${esc(m.id)}}) RETURN true`);
				summary.memoryVertices++;
			}
		} catch (err) {
			summary.failed++;
			console.error(`❌ Memory vertex/ABOUT failed for ${m.id}:`, err);
		}
	}

	// Step 8: EXPRESSES edges from the analyses of the memory's chat
	const chatNeeds = await loadAnalysesByChat(userId);
	if (chatNeeds.size > 0) {
		const linked = new Set<string>(); // memoryId::needId dedupe
		for (const m of userMemories) {
			if (!m.chat_id) continue;
			const needNames = chatNeeds.get(m.chat_id);
			if (!needNames || needNames.length === 0) continue;
			for (const needName of needNames) {
				// allow comma-split variants in the analysis value ("Wertschätzung, Würdigung")
				for (const part of needName.split(',')) {
					const needId = needsLookup.get(normalizeName(part));
					if (!needId) continue;
					const dedupeKey = `${m.id}::${needId}`;
					if (linked.has(dedupeKey)) continue;
					linked.add(dedupeKey);
					if (!EXECUTE) {
						summary.expressEdges++;
						continue;
					}
					try {
						await linkMemoryToNeed(m.id, needId);
						summary.expressEdges++;
					} catch (err) {
						summary.failed++;
						console.error(`❌ EXPRESSES link failed for memory ${m.id} -> need ${needId}:`, err);
					}
				}
			}
		}
	}
}

async function main(): Promise<number> {
	console.log(`🕸  Backfill graph from memories${EXECUTE ? ' [EXECUTE]' : ' [dry run - no writes]'}`);

	// Step 1: AGE must be available in both modes (the whole point is the graph)
	if (!(await isAgeAvailable())) {
		console.error('❌ Apache AGE is not installed on this Postgres.');
		console.error('   See docs/AGE-SETUP.md: run a Postgres image with AGE (e.g. apache/age),');
		console.error('   then run `npx tsx scripts/setup-age.ts`.');
		return 1;
	}
	if (EXECUTE) {
		await ensureGraphSchema();
		console.log('✅ Graph schema ensured');
	}

	// Step 2: Need vertices
	await backfillNeedVertices();
	const needsLookup = await buildNeedsLookup();

	// Step 3: all memories grouped by user
	const memResult = await pool.query(
		`SELECT id, user_id, person_name, value, key, chat_id FROM memories ORDER BY user_id, created`
	);
	const memories: MemoryRow[] = memResult.rows || [];
	const byUser = new Map<string, MemoryRow[]>();
	for (const m of memories) {
		const list = byUser.get(m.user_id);
		if (list) list.push(m);
		else byUser.set(m.user_id, [m]);
	}
	console.log(`📦 memories: ${memories.length} rows across ${byUser.size} users`);

	const progress = { processed: 0 };
	for (const [userId, userMemories] of byUser) {
		await processUser(userId, userMemories, needsLookup, memories.length, progress);
	}

	console.log('\n📊 Summary:');
	console.log(JSON.stringify(summary));
	return summary.failed > 0 ? 1 : 0;
}

main()
	.then((code) => process.exit(code))
	.catch((error) => {
		console.error('❌ Graph backfill failed:', error);
		process.exit(1);
	});
