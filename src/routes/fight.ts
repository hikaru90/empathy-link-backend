/**
 * Fight Mode routes — phase state machine on top of coupleSessions (type 'fight').
 * All state is server-authoritative in coupleSessions.state (see src/lib/fight.ts).
 * Responses are privacy-stripped: the other partner's coaching messages/draft are
 * never included (only draft flags via partnerDraft).
 */

import { randomUUID } from 'crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import {
	coupleEvents,
	coupleMembers,
	coupleSessions,
	needs,
	people,
	user as userTable,
} from '../../drizzle/schema.js';
import { db } from '../lib/db.js';
import {
	type FightState,
	type MediationTurn,
	type Side,
	analyzeFight,
	coachReply,
	createFightState,
	getCoaching,
	mediatorIntroTurns,
	translateTurn,
} from '../lib/fight.js';
import { classifySafetyRisk } from '../lib/chat.js';
import { cypher, isAgeAvailable, upsertLink, upsertNeedVertex, upsertPersonVertex } from '../lib/graph.js';
import type { Env } from '../types/hono.js';

/** Escape a string for inlining into a Cypher literal (mirrors graph.ts cypherEsc()). */
function cypherEsc(v: unknown): string {
	return `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r/g, '').replace(/\n/g, '\\n')}'`;
}

const app = new Hono<Env>();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function getMembership(userId: string) {
	const rows = await db
		.select()
		.from(coupleMembers)
		.where(eq(coupleMembers.userId, userId))
		.limit(1);
	return rows[0] ?? null;
}

/** Load a fight session and assert the viewer belongs to its couple. */
async function loadSession(c: Context<Env>, sessionId: string) {
	const user = c.get('user');
	if (!user) return { error: c.json({ error: 'Unauthorized' }, 401) as Response };

	const membership = await getMembership(user.id);
	if (!membership) return { error: c.json({ error: 'You are not in a couple' }, 404) as Response };

	const rows = await db.select().from(coupleSessions).where(eq(coupleSessions.id, sessionId)).limit(1);
	const session = rows[0];
	if (!session || session.coupleId !== membership.coupleId) {
		return { error: c.json({ error: 'Session not found' }, 404) as Response };
	}
	return { session, userId: user.id, coupleId: membership.coupleId };
}

/** 'a' = session creator, 'b' = other partner. */
function sideOf(session: { createdBy: string }, userId: string): Side {
	return session.createdBy === userId ? 'a' : 'b';
}

async function otherUserIdOf(coupleId: string, userId: string): Promise<string | null> {
	const rows = await db
		.select({ userId: coupleMembers.userId })
		.from(coupleMembers)
		.where(eq(coupleMembers.coupleId, coupleId));
	return rows.find((r) => r.userId !== userId)?.userId ?? null;
}

async function memberNames(coupleId: string): Promise<Record<string, string>> {
	const rows = await db
		.select({ userId: coupleMembers.userId, name: userTable.name })
		.from(coupleMembers)
		.innerJoin(userTable, eq(coupleMembers.userId, userTable.id))
		.where(eq(coupleMembers.coupleId, coupleId));
	const map: Record<string, string> = {};
	for (const r of rows) map[r.userId] = r.name || 'Partner';
	return map;
}

function coolDownRemainingSeconds(state: FightState): number {
	const remaining = new Date(state.minCoolUntil).getTime() - Date.now();
	return Math.max(0, Math.ceil(remaining / 1000));
}

async function saveSession(id: string, patch: { phase?: string; state?: FightState; completedAt?: string | null }) {
	const rows = await db
		.update(coupleSessions)
		.set(patch as any)
		.where(eq(coupleSessions.id, id))
		.returning();
	return rows[0];
}

/** Privacy-stripped view: own coaching fully, partner reduced to draft flags. */
function stripSession(
	session: { id: string; coupleId: string; type: string; phase: string; state: FightState; createdBy: string; createdAt: string; completedAt: string | null },
	viewerId: string,
) {
	const state = session.state;
	const partnerId = Object.keys(state.coaching).find((id) => id !== viewerId);
	const partnerCoaching = partnerId ? state.coaching[partnerId] : undefined;
	const partnerReady = partnerId ? state.readiness[partnerId] === true : false;
	return {
		id: session.id,
		coupleId: session.coupleId,
		type: session.type,
		phase: session.phase,
		createdBy: session.createdBy,
		createdAt: session.createdAt,
		completedAt: session.completedAt,
		state: {
			...state,
			readiness: {
				...state.readiness,
				[viewerId]: state.readiness[viewerId] === true,
				partnerReady,
			},
			coaching: {
				...state.coaching,
				...(partnerId ? { [partnerId]: undefined } : {}),
			},
			partnerDraft: partnerCoaching
				? {
						finalized: !!(partnerCoaching.draft || partnerCoaching.skipped),
						shared: partnerCoaching.draftShared,
						skipped: partnerCoaching.skipped,
					}
				: { finalized: false, shared: false, skipped: false },
			// viewer-friendly side info
			viewerSide: sideOf(session, viewerId),
			coolDownRemainingSeconds: coolDownRemainingSeconds(state),
		},
	};
}

async function logEvent(coupleId: string, actorUserId: string, type: string, payload: any = {}) {
	await db.insert(coupleEvents).values({ coupleId, type, actorUserId, payload });
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/**
 * POST /api/couple/fight — create a fight session (phase 'cool_down').
 * Body: { topic?: string }
 */
app.post('/', async (c: Context<Env>) => {
	try {
		const user = c.get('user');
		if (!user) return c.json({ error: 'Unauthorized' }, 401);
		const membership = await getMembership(user.id);
		if (!membership) return c.json({ error: 'You are not in a couple' }, 404);

		const body = await c.req.json().catch(() => ({}) as any);
		const topic = typeof body?.topic === 'string' && body.topic.trim() ? body.topic.trim() : null;

		const state = createFightState(topic);
		const inserted = await db
			.insert(coupleSessions)
			.values({
				coupleId: membership.coupleId,
				type: 'fight',
				phase: 'cool_down',
				state,
				createdBy: user.id,
			})
			.returning();

		await logEvent(membership.coupleId, user.id, 'fight_triggered', { sessionId: inserted[0].id, topic });
		return c.json({ session: stripSession(inserted[0], user.id) }, 201);
	} catch (error) {
		console.error('Error creating fight session:', error);
		return c.json({ error: 'Failed to create fight session' }, 500);
	}
});

/** GET /api/couple/fight/active — most recent non-completed/non-cancelled session. */
app.get('/active', async (c: Context<Env>) => {
	try {
		const user = c.get('user');
		if (!user) return c.json({ error: 'Unauthorized' }, 401);
		const membership = await getMembership(user.id);
		if (!membership) return c.json({ session: null });

		const rows = await db
			.select()
			.from(coupleSessions)
			.where(and(
				eq(coupleSessions.coupleId, membership.coupleId),
				eq(coupleSessions.type, 'fight'),
			))
			.orderBy(desc(coupleSessions.createdAt))
			.limit(10);
		const active = rows.find((s) => s.phase !== 'completed' && s.phase !== 'cancelled');
		return c.json({ session: active ? stripSession(active, user.id) : null });
	} catch (error) {
		console.error('Error loading active fight session:', error);
		return c.json({ error: 'Failed to load fight session' }, 500);
	}
});

/** GET /api/couple/fight/:id — privacy-stripped session detail. */
app.get('/:id', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		return c.json({ session: stripSession(loaded.session!, loaded.userId!) });
	} catch (error) {
		console.error('Error loading fight session:', error);
		return c.json({ error: 'Failed to load fight session' }, 500);
	}
});

/** POST /api/couple/fight/:id/ready — mark readiness; both ready + cool-down over → coaching. */
app.post('/:id/ready', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId, coupleId } = loaded;
		if (session!.phase !== 'cool_down') return c.json({ error: 'Not in cool-down phase' }, 409);

		const state = session!.state as FightState;
		state.readiness[userId!] = true;

		let phase = session!.phase;
		const partnerId = await otherUserIdOf(coupleId!, userId!);
		const bothReady = !!partnerId && state.readiness[partnerId] === true;
		if (bothReady && Date.now() >= new Date(state.minCoolUntil).getTime()) {
			phase = 'einzelcoaching';
		}

		const updated = await saveSession(session!.id, { phase, state });
		return c.json({ session: stripSession(updated, userId!) });
	} catch (error) {
		console.error('Error marking fight readiness:', error);
		return c.json({ error: 'Failed to mark readiness' }, 500);
	}
});

/** POST /api/couple/fight/:id/coach — private Einzelcoaching message. */
app.post('/:id/coach', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId } = loaded;
		if (session!.phase !== 'einzelcoaching') return c.json({ error: 'Not in coaching phase' }, 409);

		const body = await c.req.json().catch(() => ({}) as any);
		const message = typeof body?.message === 'string' ? body.message.trim() : '';
		if (!message) return c.json({ error: 'Message is required' }, 400);

		const state = session!.state as FightState;
		const coaching = getCoaching(state, userId!);
		coaching.messages.push({ role: 'user', content: message });

		let reply: string;
		try {
			reply = await coachReply({
				userId: userId!,
				topic: state.topic,
				messages: coaching.messages.slice(0, -1),
				message,
			});
		} catch (err) {
			console.error('Coach LLM failed:', err);
			return c.json({ error: 'Coaching ist momentan nicht verfügbar. Bitte versuche es gleich erneut.' }, 502);
		}
		coaching.messages.push({ role: 'assistant', content: reply });

		const updated = await saveSession(session!.id, { state });
		return c.json({ reply, messages: (updated.state as FightState).coaching[userId!].messages });
	} catch (error) {
		console.error('Error in fight coaching:', error);
		return c.json({ error: 'Failed to process coaching message' }, 500);
	}
});

/** POST /api/couple/fight/:id/draft — finalize own statement draft or skip. */
app.post('/:id/draft', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId } = loaded;
		if (session!.phase !== 'einzelcoaching') return c.json({ error: 'Not in coaching phase' }, 409);

		const body = await c.req.json().catch(() => ({}) as any);
		const state = session!.state as FightState;
		const coaching = getCoaching(state, userId!);

		if (body?.skipped === true) {
			coaching.skipped = true;
			coaching.draft = null;
			coaching.draftShared = false;
		} else {
			const statement = typeof body?.statement === 'string' ? body.statement.trim() : '';
			if (!statement) return c.json({ error: 'Statement is required' }, 400);
			coaching.draft = statement;
			coaching.draftShared = body?.shareWithMediator === true;
			coaching.skipped = false;
		}

		const updated = await saveSession(session!.id, { state });
		return c.json({ session: stripSession(updated, userId!) });
	} catch (error) {
		console.error('Error saving fight draft:', error);
		return c.json({ error: 'Failed to save draft' }, 500);
	}
});

/** POST /api/couple/fight/:id/start-mediation — both finalized (drafted|skipped). */
app.post('/:id/start-mediation', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId, coupleId } = loaded;
		if (session!.phase !== 'einzelcoaching') return c.json({ error: 'Not in coaching phase' }, 409);

		const state = session!.state as FightState;
		const partnerId = await otherUserIdOf(coupleId!, userId!);
		if (!partnerId) return c.json({ error: 'Partner not found' }, 404);
		const finalized = (id: string) => {
			const co = state.coaching[id];
			return !!co && (!!co.draft || co.skipped);
		};
		if (!finalized(userId!) || !finalized(partnerId)) {
			return c.json({ error: 'Beide Partner müssen ihren Entwurf finalisieren oder überspringen' }, 409);
		}

		state.mediation.floor = 'a';
		state.mediation.round = 1;
		state.mediation.mirrorPending = false;
		state.mediation.turns = [...state.mediation.turns, ...mediatorIntroTurns(new Date().toISOString())];

		const updated = await saveSession(session!.id, { phase: 'mediation', state });
		return c.json({ session: stripSession(updated, userId!) });
	} catch (error) {
		console.error('Error starting mediation:', error);
		return c.json({ error: 'Failed to start mediation' }, 500);
	}
});

/** POST /api/couple/fight/:id/turn — floor partner speaks; safety check + NVC translation. */
app.post('/:id/turn', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId, coupleId } = loaded;
		if (session!.phase !== 'mediation') return c.json({ error: 'Not in mediation phase' }, 409);

		const state = session!.state as FightState;
		const viewerSide = sideOf(session!, userId!);
		if (state.mediation.floor !== viewerSide) return c.json({ error: 'Nicht deine Redezeit' }, 403);
		if (state.mediation.mirrorPending) return c.json({ error: 'Spiegelung ausstehend' }, 409);

		const body = await c.req.json().catch(() => ({}) as any);
		const message = typeof body?.message === 'string' ? body.message.trim() : '';
		if (!message) return c.json({ error: 'Message is required' }, 400);

		const now = new Date().toISOString();

		// 1) Safety check
		const severity = await classifySafetyRisk(message, userId!);
		if (severity === 'severe') {
			state.mediation.turns.push({
				by: 'mediator',
				kind: 'system',
				text: 'Wir machen eine Pause. Es geht gerade um etwas Very Wichtiges — bitte hol dir Unterstützung. Hier findest du Hilfe: telefonseelsorge.de, Telefon 0800 111 0 111 (kostenlos, rund um die Uhr).',
				at: now,
			});
			state.readiness = {};
			state.minCoolUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
			const updated = await saveSession(session!.id, { phase: 'cool_down', state });
			return c.json({ session: stripSession(updated, userId!), crisis: true });
		}

		// 2) LLM translation
		const names = await memberNames(coupleId!);
		const partnerId = await otherUserIdOf(coupleId!, userId!);
		const speakerName = names[userId!] || 'Partner';
		const otherName = (partnerId && names[partnerId]) || 'Partner';
		const ownCoaching = state.coaching[userId!];

		let translation;
		try {
			translation = await translateTurn({
				userId: userId!,
				speakerName,
				otherName,
				topic: state.topic,
				rawMessage: message,
				recentTurns: state.mediation.turns,
				draft: ownCoaching?.draftShared ? ownCoaching.draft : null,
			});
		} catch (err) {
			console.error('translateTurn LLM failed:', err);
			return c.json({ error: 'Übersetzung ist momentan nicht verfügbar. Bitte versuche es gleich erneut.' }, 502);
		}

		// 3) Statement + translation turns
		state.mediation.turns.push({ by: viewerSide, kind: 'statement', text: message, at: now });
		state.mediation.turns.push({
			by: 'mediator',
			kind: 'translation',
			text: translation.mediatorMessage,
			meta: {
				observation: translation.observation,
				feeling: translation.feeling,
				need: translation.need,
				request: translation.request,
				escalation: translation.escalation,
				suggestPause: translation.suggestPause,
			},
			at: now,
		});

		// 4) Auto-park new topics
		for (const t of translation.newTopics) {
			if (state.topic && t.trim() !== state.topic && !state.mediation.parked.some((p) => p.topic === t)) {
				state.mediation.parked.push({ topic: t, at: now });
				state.mediation.turns.push({ by: 'mediator', kind: 'topic', text: `Thema parkiert: „${t}"`, at: now });
			}
		}

		// 5) Mirror pending
		state.mediation.mirrorPending = true;

		const updated = await saveSession(session!.id, { state });
		return c.json({
			session: stripSession(updated, userId!),
			mediator: {
				mediatorMessage: translation.mediatorMessage,
				observation: translation.observation,
				feeling: translation.feeling,
				need: translation.need,
				request: translation.request,
				escalation: translation.escalation,
				suggestPause: translation.suggestPause,
			},
		});
	} catch (error) {
		console.error('Error in mediation turn:', error);
		return c.json({ error: 'Failed to process turn' }, 500);
	}
});

/** POST /api/couple/fight/:id/mirror — non-floor partner mirrors what they heard. */
app.post('/:id/mirror', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId } = loaded;
		if (session!.phase !== 'mediation') return c.json({ error: 'Not in mediation phase' }, 409);

		const state = session!.state as FightState;
		const viewerSide = sideOf(session!, userId!);
		if (state.mediation.floor === viewerSide) return c.json({ error: 'Nicht deine Redezeit' }, 403);
		if (!state.mediation.mirrorPending) return c.json({ error: 'Keine Spiegelung ausstehend' }, 409);

		const body = await c.req.json().catch(() => ({}) as any);
		const text = typeof body?.text === 'string' ? body.text.trim() : '';
		if (!text) return c.json({ error: 'Text is required' }, 400);

		state.mediation.turns.push({ by: viewerSide, kind: 'mirror', text, at: new Date().toISOString() });
		const updated = await saveSession(session!.id, { state });
		return c.json({ session: stripSession(updated, userId!) });
	} catch (error) {
		console.error('Error saving mirror:', error);
		return c.json({ error: 'Failed to save mirror' }, 500);
	}
});

/** POST /api/couple/fight/:id/confirm — floor speaker confirms (or corrects) the mirror; switch floor. */
app.post('/:id/confirm', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId } = loaded;
		if (session!.phase !== 'mediation') return c.json({ error: 'Not in mediation phase' }, 409);

		const state = session!.state as FightState;
		const viewerSide = sideOf(session!, userId!);
		if (state.mediation.floor !== viewerSide) return c.json({ error: 'Nur der Sprecher bestätigt' }, 403);
		if (!state.mediation.mirrorPending) return c.json({ error: 'Keine Spiegelung ausstehend' }, 409);

		const body = await c.req.json().catch(() => ({}) as any);
		const corrected = typeof body?.correctedMirror === 'string' ? body.correctedMirror.trim() : '';

		if (corrected) {
			const lastMirror = [...state.mediation.turns].reverse().find((t) => t.kind === 'mirror');
			if (lastMirror) lastMirror.text = corrected;
			state.mediation.turns.push({
				by: 'mediator',
				kind: 'system',
				text: 'Die Spiegelung wurde vom Sprecher korrigiert.',
				at: new Date().toISOString(),
			});
		}

		state.mediation.mirrorPending = false;

		// Floor switching: a → b; when both had the floor this round, next round starts with a.
		if (state.mediation.floor === 'a') {
			state.mediation.floor = 'b';
		} else {
			state.mediation.round += 1;
			state.mediation.floor = 'a';
		}

		const updated = await saveSession(session!.id, { state });
		return c.json({ session: stripSession(updated, userId!) });
	} catch (error) {
		console.error('Error confirming mirror:', error);
		return c.json({ error: 'Failed to confirm mirror' }, 500);
	}
});

/** POST /api/couple/fight/:id/park — park the current topic, take the next from the queue. */
app.post('/:id/park', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId } = loaded;
		if (session!.phase !== 'mediation') return c.json({ error: 'Not in mediation phase' }, 409);

		const state = session!.state as FightState;
		const now = new Date().toISOString();

		// Explicit topic from body wins over the current one.
		const body = await c.req.json().catch(() => ({}) as any);
		const explicit = typeof body?.topic === 'string' && body.topic.trim() ? body.topic.trim() : null;
		const topicToPark = explicit || state.topic;

		if (topicToPark && !state.mediation.parked.some((p) => p.topic === topicToPark)) {
			state.mediation.parked.push({ topic: topicToPark, at: now });
			state.mediation.turns.push({ by: 'mediator', kind: 'topic', text: `Thema parkiert: „${topicToPark}"`, at: now });
		}

		if (state.topics.length > 0) {
			state.topic = state.topics.shift()!;
			state.mediation.turns.push({ by: 'mediator', kind: 'topic', text: `Neues Thema: „${state.topic}"`, at: now });
		} else if (!explicit) {
			state.topic = null; // mediator free topic
		}

		const updated = await saveSession(session!.id, { state });
		return c.json({ session: stripSession(updated, userId!) });
	} catch (error) {
		console.error('Error parking topic:', error);
		return c.json({ error: 'Failed to park topic' }, 500);
	}
});

/** POST /api/couple/fight/:id/pause — cool-down break, keep turns. */
app.post('/:id/pause', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId } = loaded;
		if (session!.phase !== 'mediation') return c.json({ error: 'Not in mediation phase' }, 409);

		const state = session!.state as FightState;
		state.mediation.turns.push({
			by: 'mediator',
			kind: 'system',
			text: 'Pause gemacht. Gut, dass ihr auf euch achtet.',
			at: new Date().toISOString(),
		});
		state.readiness = {};
		state.minCoolUntil = new Date(Date.now() + 10 * 60 * 1000).toISOString();

		const updated = await saveSession(session!.id, { phase: 'cool_down', state });
		return c.json({ session: stripSession(updated, userId!) });
	} catch (error) {
		console.error('Error pausing fight session:', error);
		return c.json({ error: 'Failed to pause' }, 500);
	}
});

/** POST /api/couple/fight/:id/finish — end mediation, enter repair. */
app.post('/:id/finish', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId } = loaded;
		if (session!.phase !== 'mediation') return c.json({ error: 'Not in mediation phase' }, 409);

		const updated = await saveSession(session!.id, { phase: 'repair' });
		return c.json({ session: stripSession(updated, userId!) });
	} catch (error) {
		console.error('Error finishing mediation:', error);
		return c.json({ error: 'Failed to finish mediation' }, 500);
	}
});

/** POST /api/couple/fight/:id/agreement — add a repair agreement (repair phase). */
app.post('/:id/agreement', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId } = loaded;
		if (session!.phase !== 'repair') return c.json({ error: 'Not in repair phase' }, 409);

		const body = await c.req.json().catch(() => ({}) as any);
		const text = typeof body?.text === 'string' ? body.text.trim() : '';
		if (!text) return c.json({ error: 'Text is required' }, 400);

		const state = session!.state as FightState;
		state.agreements.push({ id: randomUUID(), text, confirmedBy: [] });

		const updated = await saveSession(session!.id, { state });
		return c.json({ session: stripSession(updated, userId!) });
	} catch (error) {
		console.error('Error adding agreement:', error);
		return c.json({ error: 'Failed to add agreement' }, 500);
	}
});

/** POST /api/couple/fight/:id/agreement/:agreementId/confirm — viewer confirms an agreement. */
app.post('/:id/agreement/:agreementId/confirm', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId } = loaded;
		if (session!.phase !== 'repair') return c.json({ error: 'Not in repair phase' }, 409);

		const state = session!.state as FightState;
		const agreement = state.agreements.find((a) => a.id === c.req.param('agreementId'));
		if (!agreement) return c.json({ error: 'Agreement not found' }, 404);
		if (!agreement.confirmedBy.includes(userId!)) agreement.confirmedBy.push(userId!);

		const updated = await saveSession(session!.id, { state });
		return c.json({ session: stripSession(updated, userId!) });
	} catch (error) {
		console.error('Error confirming agreement:', error);
		return c.json({ error: 'Failed to confirm agreement' }, 500);
	}
});

/** POST /api/couple/fight/:id/complete — needs ≥1 agreement confirmed by both; runs analysis + graph writes. */
app.post('/:id/complete', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId, coupleId } = loaded;
		if (session!.phase !== 'repair') return c.json({ error: 'Not in repair phase' }, 409);

		const state = session!.state as FightState;
		const memberRows = await db
			.select({ userId: coupleMembers.userId })
			.from(coupleMembers)
			.where(eq(coupleMembers.coupleId, coupleId!));

		const bothConfirmed = state.agreements.some(
			(a) => memberRows.every((m) => a.confirmedBy.includes(m.userId)) && memberRows.length > 0,
		);
		if (!bothConfirmed) {
			return c.json({ error: 'Mindestens eine Vereinbarung muss von beiden bestätigt sein' }, 409);
		}

		// Analysis LLM (best-effort — completion must succeed even if the LLM fails)
		let analysis: any = null;
		try {
			analysis = await analyzeFight({
				coupleId: coupleId!,
				topic: state.topic,
				turns: state.mediation.turns,
				agreements: state.agreements,
			});
		} catch (err) {
			console.error('fight analysis LLM failed (continuing):', err);
		}
		state.analysis = analysis;

		const completedAt = new Date().toISOString();
		const updated = await saveSession(session!.id, { phase: 'completed', state, completedAt });
		await logEvent(coupleId!, userId!, 'fight_completed', { sessionId: session!.id, topic: state.topic });

		// Graph writes (best-effort, skip silently when AGE is unavailable)
		try {
			if (await isAgeAvailable()) {
				const userIds = memberRows.map((m) => m.userId);
				let personRows = await db.select().from(people).where(inArray(people.userId, userIds));
				for (const uid of userIds) {
					let person = personRows.find((p) => p.userId === uid);
					if (!person) {
						const name = (await memberNames(coupleId!))[uid] || 'Partner';
						const inserted = await db
							.insert(people)
							.values({ userId: uid, canonicalName: name, relationshipType: 'partner' })
							.returning();
						person = inserted[0];
						personRows.push(person);
					}
					await upsertPersonVertex({ id: person.id, name: person.canonicalName, role: 'partner' });
				}

				const [personA] = personRows.filter((p) => p.userId === session!.createdBy);
				const personB = personRows.find((p) => p.userId !== session!.createdBy);
				if (personA && personB) {
					// :Fight vertex + ABOUT edges
					await cypher(`MERGE (f:Fight {id: ${cypherEsc(session!.id)}}) RETURN true`);
					if (analysis?.summary) {
						await cypher(`MATCH (f:Fight {id: ${cypherEsc(session!.id)}}) SET f.summary = ${cypherEsc(analysis.summary)} RETURN true`);
					}
					await cypher(`MATCH (f:Fight {id: ${cypherEsc(session!.id)}}), (p:Person {id: ${cypherEsc(personA.id)}}) MERGE (f)-[:ABOUT]->(p) RETURN true`);
					await cypher(`MATCH (f:Fight {id: ${cypherEsc(session!.id)}}), (p:Person {id: ${cypherEsc(personB.id)}}) MERGE (f)-[:ABOUT]->(p) RETURN true`);

					// EXPRESSES edges to Need vertices matched against the needs table (case-insensitive)
					const allNeeds = [...new Set([...(analysis?.needsA || []), ...(analysis?.needsB || [])])];
					if (allNeeds.length > 0) {
						const lower = allNeeds.map((n) => n.toLowerCase());
						const needRows = await db.select().from(needs);
						for (const need of needRows) {
							if (lower.includes(need.nameDE.toLowerCase()) || lower.includes(need.nameEN.toLowerCase())) {
								await upsertNeedVertex(need.id, need.nameDE);
								await cypher(`MATCH (f:Fight {id: ${cypherEsc(session!.id)}}), (n:Need {id: ${cypherEsc(need.id)}}) MERGE (f)-[:EXPRESSES]->(n) RETURN true`);
							}
						}
					}

					// Tension LINK between the partners
					await upsertLink(personA.id, personB.id, 'tension', state.topic || undefined);
				}
			}
		} catch (err) {
			console.error('fight graph writes failed (non-fatal):', err);
		}

		return c.json({ session: stripSession(updated, userId!) });
	} catch (error) {
		console.error('Error completing fight session:', error);
		return c.json({ error: 'Failed to complete fight session' }, 500);
	}
});

/** DELETE /api/couple/fight/:id — cancel (any phase except completed). */
app.delete('/:id', async (c: Context<Env>) => {
	try {
		const loaded = await loadSession(c, c.req.param('id'));
		if (loaded.error) return loaded.error;
		const { session, userId } = loaded;
		if (session!.phase === 'completed') return c.json({ error: 'Session already completed' }, 409);

		await saveSession(session!.id, { phase: 'cancelled' });
		return c.json({ success: true });
	} catch (error) {
		console.error('Error cancelling fight session:', error);
		return c.json({ error: 'Failed to cancel fight session' }, 500);
	}
});

export default app;
