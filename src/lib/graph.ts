/**
 * Apache AGE graph layer.
 *
 * Graph model (stored in the AGE graph, mirroring relational rows which remain
 * the source of truth - people/memories/needs tables):
 *
 *   (:Person {id, name, role})          - mirrors `people` rows
 *   (:Need {id, name})                  - mirrors `needs` rows
 *   (:Memory {id})                      - mirrors `memories` rows
 *   (Memory)-[:ABOUT]->(Person)         - the person a memory is about
 *   (Memory)-[:EXPRESSES]->(Need)       - need expressed in a memory
 *   (Person)-[:LINK {kind, note}]->(Person) - relationship between people
 *                                         kind: tension | alliance | kinship | other
 *
 * All queries are user-scoped by passing explicit person-id lists; there is no
 * User vertex. Every helper degrades gracefully: callers in request paths must
 * wrap calls in try/catch and continue without graph context when AGE is not
 * installed (see isAgeAvailable()).
 */

import { pool } from './db.js';
import 'dotenv/config';

export const GRAPH_NAME = (process.env.AGE_GRAPH_NAME || 'empathy_link').replace(/'/g, '');

export type LinkKind = 'tension' | 'alliance' | 'kinship' | 'other';

export interface PersonVertex {
	id: string;
	name: string;
	role: string;
}

export interface GraphLink {
	aId: string;
	aName: string;
	aRole: string;
	bId: string;
	bName: string;
	bRole: string;
	kind: string;
	note: string | null;
}

export interface GraphBlindSpotContext {
	/** Tension LINKs between the user's people (conflict triangles). */
	triangles: GraphLink[];
	/** Same need expressed across different people's memories. */
	sharedNeeds: Array<{ needName: string; aName: string; bName: string; count: number }>;
	/** Need frequency grouped by relationship role (authority/family/partner/...). */
	roleNeeds: Array<{ role: string; needName: string; count: number }>;
}

const AGE_SETUP_HINT =
	'Apache AGE is not installed on this Postgres. See docs/AGE-SETUP.md: ' +
	'run a Postgres image with AGE (e.g. apache/age), then run `npx tsx scripts/setup-age.ts`.';

let ageAvailableCache: boolean | null = null;

/** Whether the AGE extension is installed on the connected database (cached). */
export async function isAgeAvailable(): Promise<boolean> {
	if (ageAvailableCache !== null) return ageAvailableCache;
	try {
		const r = await pool.query(`SELECT 1 FROM pg_extension WHERE extname = 'age'`);
		ageAvailableCache = r.rows.length > 0;
	} catch {
		ageAvailableCache = false;
	}
	return ageAvailableCache;
}

/**
 * Escape a value for inlining into a Cypher literal.
 * Only internal values (uuids, validated names, notes) are ever inlined;
 * all of them pass through here.
 */
function esc(v: unknown): string {
	if (v === null || v === undefined) return 'null';
	if (typeof v === 'number' && Number.isFinite(v)) return String(v);
	if (typeof v === 'boolean') return String(v);
	if (Array.isArray(v)) return `[${v.map(esc).join(',')}]`;
	const s = String(v)
		.replace(/\\/g, '\\\\')
		.replace(/'/g, "\\'")
		.replace(/\r/g, '')
		.replace(/\n/g, '\\n');
	return `'${s}'`;
}

/**
 * Run an openCypher query against the graph.
 * Convention: RETURN a single expression (map or scalar) per row - it comes
 * back as one agtype column which we parse into objects.
 */
export async function cypher<T = any>(query: string): Promise<T[]> {
	const sqlText = `SELECT v FROM ag_catalog.cypher('${GRAPH_NAME}', $g$${query}$g$) AS (v ag_catalog.agtype)`;
	const result = await pool.query(sqlText);
	return result.rows.map((row: any) => {
		const raw = row.v;
		if (raw === null || raw === undefined) return raw;
		if (typeof raw === 'object') return raw as T;
		try {
			return JSON.parse(raw) as T;
		} catch {
			return raw as unknown as T;
		}
	});
}

/** Ensure AGE + graph + labels exist. Idempotent; throws with a clear hint if AGE is missing. */
let schemaEnsured = false;
export async function ensureGraphSchema(): Promise<void> {
	if (schemaEnsured) return;
	if (!(await isAgeAvailable())) {
		throw new Error(AGE_SETUP_HINT);
	}

	// Graph (ignore "already exists")
	const graphs = await pool.query(
		`SELECT 1 FROM ag_catalog.ag_graph WHERE name = '${GRAPH_NAME}'`
	);
	if (graphs.rows.length === 0) {
		await pool.query(`SELECT ag_catalog.create_graph('${GRAPH_NAME}')`);
	}

	// Labels (ignore duplicates)
	const labels: Array<[kind: 'v' | 'e', name: string]> = [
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
			await pool.query(`SELECT ag_catalog.${fn}('${GRAPH_NAME}', '${name}')`);
		} catch (err: any) {
			if (!/already exists/i.test(err?.message || '')) throw err;
		}
	}

	// Unique id indexes on label tables (label tables are regular Postgres tables)
	for (const label of ['Person', 'Need', 'Memory']) {
		try {
			await pool.query(
				`CREATE UNIQUE INDEX IF NOT EXISTS ${label.toLowerCase()}_id_idx ON ${GRAPH_NAME}."${label}" ((properties->>'id'))`
			);
		} catch (err: any) {
			console.warn(`⚠️ Graph index on ${label} failed (non-fatal):`, err?.message);
		}
	}

	schemaEnsured = true;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export async function upsertPersonVertex(person: PersonVertex): Promise<void> {
	await ensureGraphSchema();
	await cypher(`
		MERGE (p:Person {id: ${esc(person.id)}})
		ON CREATE SET p.name = ${esc(person.name)}, p.role = ${esc(person.role)}
		ON MATCH SET p.name = ${esc(person.name)}, p.role = ${esc(person.role)}
		RETURN true
	`);
}

export async function upsertNeedVertex(id: string, name: string): Promise<void> {
	await ensureGraphSchema();
	await cypher(`
		MERGE (n:Need {id: ${esc(id)}})
		ON CREATE SET n.name = ${esc(name)}
		ON MATCH SET n.name = ${esc(name)}
		RETURN true
	`);
}

/** Create the Memory vertex and its ABOUT edge (personId optional). */
export async function linkMemoryToPerson(memoryId: string, personId: string): Promise<void> {
	await ensureGraphSchema();
	await cypher(`
		MERGE (m:Memory {id: ${esc(memoryId)}})
		WITH m
		MATCH (p:Person {id: ${esc(personId)}})
		MERGE (m)-[:ABOUT]->(p)
		RETURN true
	`);
}

/** Create the Memory vertex if needed and link a need it expresses. */
export async function linkMemoryToNeed(memoryId: string, needId: string): Promise<void> {
	await ensureGraphSchema();
	await cypher(`
		MERGE (m:Memory {id: ${esc(memoryId)}})
		WITH m
		MATCH (n:Need {id: ${esc(needId)}})
		MERGE (m)-[:EXPRESSES]->(n)
		RETURN true
	`);
}

/** Create or update a relationship LINK between two people (idempotent per kind). */
export async function upsertLink(
	personAId: string,
	personBId: string,
	kind: LinkKind,
	note?: string | null
): Promise<void> {
	if (personAId === personBId) return;
	await ensureGraphSchema();
	await cypher(`
		MATCH (a:Person {id: ${esc(personAId)}}), (b:Person {id: ${esc(personBId)}})
		MERGE (a)-[l:LINK {kind: ${esc(kind)}}]->(b)
		ON CREATE SET l.note = ${esc(note ?? null)}, l.created = timestamp()
		RETURN true
	`);
}

/** Remove Memory vertices (and their edges) when memories are deleted. */
export async function removeMemoryNodes(memoryIds: string[]): Promise<void> {
	if (memoryIds.length === 0) return;
	if (!(await isAgeAvailable())) return;
	try {
		await cypher(`
			MATCH (m:Memory)
			WHERE m.id IN [${memoryIds.map(esc).join(',')}]
			DETACH DELETE m
			RETURN true
		`);
	} catch (err) {
		console.warn('⚠️ Graph cleanup for deleted memories failed (non-fatal):', err);
	}
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Memory ids attached to a person (unsorted - order/limit via SQL afterwards). */
export async function getPersonMemoryIds(personId: string): Promise<string[]> {
	if (!(await isAgeAvailable())) return [];
	try {
		const rows = await cypher<{ id: string }>(`
			MATCH (m:Memory)-[:ABOUT]->(p:Person {id: ${esc(personId)}})
			RETURN m.id AS x
		`);
		// RETURN m.id returns the raw value (column v), not a map
		return rows
			.map((r: any) => (typeof r === 'object' && r !== null ? (r as any).x ?? (r as any).id : r))
			.filter((v: any): v is string => typeof v === 'string');
	} catch (err) {
		console.warn('⚠️ getPersonMemoryIds failed (non-fatal):', err);
		return [];
	}
}

/**
 * People from the user's network explicitly mentioned in a message
 * (case-insensitive match on canonical name or aliases).
 */
export async function findMentionedPeople(
	userId: string,
	message: string
): Promise<PersonRecord[]> {
	const { people } = await import('../../drizzle/schema.js');
	const { eq } = await import('drizzle-orm');
	const rows = (await pool.query(
		`SELECT id, canonical_name, relationship_type, aliases FROM people WHERE user_id = $1`,
		[userId]
	)) as any;
	const candidates: PersonRecord[] = (rows.rows || []).map((r: any) => ({
		id: r.id,
		canonicalName: r.canonical_name,
		relationshipType: r.relationship_type,
		aliases: r.aliases || null
	}));

	const messageLower = message.toLowerCase();
	return candidates.filter((p) => {
		const names = [p.canonicalName, ...(p.aliases || [])]
			.filter(Boolean)
			.map((n) => n.toLowerCase().trim());
		return names.some((n) => n.length >= 3 && messageLower.includes(n));
	});
}

export interface PersonRecord {
	id: string;
	canonicalName: string;
	relationshipType: string;
	aliases: string[] | null;
}

export interface RelationshipContext {
	people: PersonRecord[];
	/** Recent memories per person id (newest first). */
	memoriesByPerson: Record<string, Array<{ id: string; key: string | null; value: string; type: string; created: string }>>;
	/** LINK edges among the user's people. */
	links: GraphLink[];
}

/**
 * Structured relationship context for a set of people: the people rows,
 * their most recent memories, and the LINK edges among the user's network.
 * Returns an empty context (no throw) if AGE is unavailable.
 */
export async function getRelationshipContext(
	userId: string,
	personIds: string[],
	limitPerPerson: number = 10
): Promise<RelationshipContext> {
	const empty: RelationshipContext = { people: [], memoriesByPerson: {}, links: [] };
	if (personIds.length === 0) return empty;

	const { people } = await import('../../drizzle/schema.js');
	const { eq, inArray, and, desc } = await import('drizzle-orm');
	const { db } = await import('./db.js');

	const personRows = await db
		.select()
		.from(people)
		.where(and(eq(people.userId, userId), inArray(people.id, personIds)));
	if (personRows.length === 0) return empty;

	const context: RelationshipContext = {
		people: personRows.map((p) => ({
			id: p.id,
			canonicalName: p.canonicalName,
			relationshipType: p.relationshipType,
			aliases: p.aliases ?? null
		})),
		memoriesByPerson: {},
		links: []
	};

	// Recent memories per person: graph for the ids, SQL for the content
	const allPersonIds = personRows.map((p) => p.id);
	for (const personId of allPersonIds) {
		const memoryIds = await getPersonMemoryIds(personId);
		if (memoryIds.length === 0) {
			context.memoriesByPerson[personId] = [];
			continue;
		}
		const memoryRows = await pool.query(
			`SELECT id, key, value, type, created FROM memories
			 WHERE id = ANY($1::uuid[])
			 AND (expires_at IS NULL OR expires_at > NOW())
			 ORDER BY created DESC LIMIT ${limitPerPerson}`,
			[memoryIds]
		);
		context.memoriesByPerson[personId] = (memoryRows.rows || []).map((r: any) => ({
			id: r.id,
			key: r.key,
			value: r.value,
			type: r.type,
			created: r.created
		}));
	}

	// LINK edges among this user's people
	if (await isAgeAvailable()) {
		try {
			const idList = `[${allPersonIds.map(esc).join(',')}]`;
			const rows = await cypher<any>(`
				MATCH (a:Person)-[l:LINK]-(b:Person)
				WHERE a.id IN ${idList} AND b.id IN ${idList} AND a.id < b.id
				RETURN {aId: a.id, aName: a.name, aRole: a.role, bId: b.id, bName: b.name, bRole: b.role, kind: l.kind, note: l.note}
			`);
			context.links = rows.filter((r: any) => r && r.aId);
		} catch (err) {
			console.warn('⚠️ Relationship LINK query failed (non-fatal):', err);
		}
	}

	return context;
}

/**
 * Blind-spot pattern context derived from the graph:
 * tension links, needs shared across relationships, needs grouped by role.
 * Returns an empty context (no throw) if AGE is unavailable.
 */
export async function getBlindSpotContext(userId: string): Promise<GraphBlindSpotContext> {
	const empty: GraphBlindSpotContext = { triangles: [], sharedNeeds: [], roleNeeds: [] };
	if (!(await isAgeAvailable())) return empty;

	const { people } = await import('../../drizzle/schema.js');
	const { eq } = await import('drizzle-orm');
	const { db } = await import('./db.js');

	const personRows = await db.select().from(people).where(eq(people.userId, userId));
	if (personRows.length < 2) return empty;
	const idList = `[${personRows.map((p) => esc(p.id)).join(',')}]`;

	try {
		// 1. Conflict triangles: tension LINKs between the user's people
		const triangles = await cypher<any>(`
			MATCH (a:Person)-[l:LINK]-(b:Person)
			WHERE l.kind = 'tension' AND a.id IN ${idList} AND b.id IN ${idList} AND a.id < b.id
			RETURN {aId: a.id, aName: a.name, aRole: a.role, bId: b.id, bName: b.name, bRole: b.role, kind: l.kind, note: l.note}
		`);

		// 2. Same need expressed across two different people's memories
		const sharedRaw = await cypher<any>(`
			MATCH (m1:Memory)-[:ABOUT]->(a:Person),
			      (m1)-[:EXPRESSES]->(n:Need),
			      (m2:Memory)-[:EXPRESSES]->(n),
			      (m2)-[:ABOUT]->(b:Person)
			WHERE a.id IN ${idList} AND b.id IN ${idList} AND a.id < b.id
			RETURN {needName: n.name, aName: a.name, bName: b.name}
		`);
		const sharedMap = new Map<string, number>();
		for (const row of sharedRaw) {
			if (!row?.needName) continue;
			const key = `${row.needName}|${row.aName}|${row.bName}`;
			sharedMap.set(key, (sharedMap.get(key) || 0) + 1);
		}
		const sharedNeeds = [...sharedMap.entries()].map(([key, count]) => {
			const [needName, aName, bName] = key.split('|');
			return { needName, aName, bName, count };
		});

		// 3. Needs grouped by relationship role
		const roleRaw = await cypher<any>(`
			MATCH (m:Memory)-[:ABOUT]->(p:Person), (m)-[:EXPRESSES]->(n:Need)
			WHERE p.id IN ${idList}
			RETURN {role: p.role, needName: n.name}
		`);
		const roleMap = new Map<string, number>();
		for (const row of roleRaw) {
			if (!row?.role || !row?.needName) continue;
			const key = `${row.role}|${row.needName}`;
			roleMap.set(key, (roleMap.get(key) || 0) + 1);
		}
		const roleNeeds = [...roleMap.entries()]
			.map(([key, count]) => {
				const [role, needName] = key.split('|');
				return { role, needName, count };
			})
			.sort((a, b) => b.count - a.count)
			.slice(0, 20);

		return { triangles: triangles.filter((t: any) => t && t.aId), sharedNeeds, roleNeeds };
	} catch (err) {
		console.warn('⚠️ Blind-spot graph context failed (non-fatal):', err);
		return empty;
	}
}
