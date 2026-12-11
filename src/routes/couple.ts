/**
 * Couple API routes (Phase 1 couples foundation)
 *
 * Rules:
 * - A couple has at most 2 members.
 * - A user is in at most one couple (UNIQUE(couple_members.user_id)).
 * - Invite codes are 8 chars from an unambiguous alphabet (no 0/O/1/I/L),
 *   generated with node crypto, and expire after 7 days.
 */

import { randomInt } from 'crypto';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import {
	couples,
	coupleEvents,
	coupleInvites,
	coupleMembers,
	user as userTable,
	people,
} from '../../drizzle/schema.js';
import { db } from '../lib/db.js';
import type { Env } from '../types/hono.js';

const MAX_MEMBERS = 2;
const INVITE_CODE_LENGTH = 8;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Unambiguous alphabet: no 0/O, no 1/I/L
const INVITE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

const app = new Hono<Env>();

/** Cryptographically random invite code from the unambiguous alphabet. */
function generateInviteCode(): string {
	let code = '';
	for (let i = 0; i < INVITE_CODE_LENGTH; i++) {
		code += INVITE_ALPHABET[randomInt(INVITE_ALPHABET.length)];
	}
	return code;
}

function inviteExpiryIso(): string {
	return new Date(Date.now() + INVITE_TTL_MS).toISOString();
}

function isExpired(expiresAt: string): boolean {
	return new Date(expiresAt).getTime() <= Date.now();
}

async function getMembership(userId: string) {
	const rows = await db
		.select()
		.from(coupleMembers)
		.where(eq(coupleMembers.userId, userId))
		.limit(1);
	return rows[0] ?? null;
}

async function getCouple(coupleId: string) {
	const rows = await db.select().from(couples).where(eq(couples.id, coupleId)).limit(1);
	return rows[0] ?? null;
}

/** Members of a couple with name/image joined from the user table. */
async function getMembers(coupleId: string) {
	return db
		.select({
			userId: coupleMembers.userId,
			name: userTable.name,
			image: userTable.image,
			role: coupleMembers.role,
			joinedAt: coupleMembers.joinedAt,
		})
		.from(coupleMembers)
		.innerJoin(userTable, eq(coupleMembers.userId, userTable.id))
		.where(eq(coupleMembers.coupleId, coupleId))
		.orderBy(asc(coupleMembers.joinedAt));
}

/** Newest active (unaccepted, unexpired) invite of a couple. */
async function getActiveInvite(coupleId: string) {
	const rows = await db
		.select()
		.from(coupleInvites)
		.where(and(
			eq(coupleInvites.coupleId, coupleId),
			isNull(coupleInvites.acceptedBy),
			gt(coupleInvites.expiresAt, new Date().toISOString()),
		))
		.orderBy(asc(coupleInvites.createdAt))
		.limit(1);
	return rows[0] ?? null;
}

async function createInvite(coupleId: string, createdBy: string) {
	const expiresAt = inviteExpiryIso();
	let lastError: unknown;
	for (let attempt = 0; attempt < 5; attempt++) {
		try {
			const rows = await db
				.insert(coupleInvites)
				.values({ coupleId, code: generateInviteCode(), createdBy, expiresAt })
				.returning();
			return rows[0];
		} catch (error: any) {
			lastError = error;
			// 23505 = unique_violation (rare code collision) — retry with a new code
			if (error?.code !== '23505') throw error;
		}
	}
	throw lastError;
}

/**
 * Create a couple
 * POST /api/couple
 * Body: { name?: string }
 * 201 { couple, members, invite } | 409 if already in a couple
 */
app.post('/', async (c: Context<Env>) => {
	try {
		const user = c.get('user');
		if (!user) {
			return c.json({ error: 'Unauthorized' }, 401);
		}

		const body = await c.req.json().catch(() => ({}) as any);
		const name = typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : null;

		const existing = await getMembership(user.id);
		if (existing) {
			return c.json({ error: 'You are already in a couple' }, 409);
		}

		const insertedCouples = await db.insert(couples).values({ name }).returning();
		const couple = insertedCouples[0];

		await db.insert(coupleMembers).values({
			coupleId: couple.id,
			userId: user.id,
			role: 'partner_a',
		});

		const invite = await createInvite(couple.id, user.id);
		const members = await getMembers(couple.id);

		return c.json({
			couple,
			members,
			invite: { code: invite.code, expiresAt: invite.expiresAt },
		}, 201);
	} catch (error) {
		console.error('Error creating couple:', error);
		return c.json({ error: 'Failed to create couple' }, 500);
	}
});

/**
 * Get the current user's couple
 * GET /api/couple
 * 200 { couple: null } or { couple, members, invite }
 */
app.get('/', async (c: Context<Env>) => {
	try {
		const user = c.get('user');
		if (!user) {
			return c.json({ error: 'Unauthorized' }, 401);
		}

		const membership = await getMembership(user.id);
		if (!membership) {
			return c.json({ couple: null, members: [], invite: null });
		}

		const couple = await getCouple(membership.coupleId);
		const members = await getMembers(membership.coupleId);
		const invite = await getActiveInvite(membership.coupleId);

		return c.json({
			couple,
			members,
			invite: invite ? { code: invite.code, expiresAt: invite.expiresAt } : null,
		});
	} catch (error) {
		console.error('Error loading couple:', error);
		return c.json({ error: 'Failed to load couple' }, 500);
	}
});

/**
 * Create a new invite for the current user's couple
 * POST /api/couple/invite
 * 200 { code, expiresAt } | 404 if not in a couple | 409 if couple is full
 */
app.post('/invite', async (c: Context<Env>) => {
	try {
		const user = c.get('user');
		if (!user) {
			return c.json({ error: 'Unauthorized' }, 401);
		}

		const membership = await getMembership(user.id);
		if (!membership) {
			return c.json({ error: 'You are not in a couple yet' }, 404);
		}

		const members = await getMembers(membership.coupleId);
		if (members.length >= MAX_MEMBERS) {
			return c.json({ error: 'This couple already has 2 members' }, 409);
		}

		// Invalidate previous unaccepted invites
		await db.delete(coupleInvites).where(and(
			eq(coupleInvites.coupleId, membership.coupleId),
			isNull(coupleInvites.acceptedBy),
		));

		const invite = await createInvite(membership.coupleId, user.id);

		return c.json({ code: invite.code, expiresAt: invite.expiresAt });
	} catch (error) {
		console.error('Error creating invite:', error);
		return c.json({ error: 'Failed to create invite' }, 500);
	}
});

/**
 * Accept an invite and join the couple
 * POST /api/couple/accept
 * Body: { code: string }
 * 200 { couple, members } | 400/409 with a clear error message
 */
app.post('/accept', async (c: Context<Env>) => {
	try {
		const user = c.get('user');
		if (!user) {
			return c.json({ error: 'Unauthorized' }, 401);
		}

		const body = await c.req.json().catch(() => ({}) as any);
		const code = typeof body?.code === 'string' ? body.code.trim().toUpperCase() : '';
		if (!code) {
			return c.json({ error: 'Invite code is required' }, 400);
		}

		const invites = await db
			.select()
			.from(coupleInvites)
			.where(eq(coupleInvites.code, code))
			.limit(1);
		const invite = invites[0];
		if (!invite) {
			return c.json({ error: 'Invite code not found' }, 400);
		}
		if (isExpired(invite.expiresAt)) {
			return c.json({ error: 'This invite has expired' }, 400);
		}
		if (invite.acceptedBy) {
			return c.json({ error: 'This invite has already been accepted' }, 409);
		}
		if (invite.createdBy === user.id) {
			return c.json({ error: 'You cannot accept your own invite' }, 400);
		}

		const existingMembership = await getMembership(user.id);
		if (existingMembership) {
			return c.json({ error: 'You are already in a couple' }, 409);
		}

		const members = await getMembers(invite.coupleId);
		if (members.length >= MAX_MEMBERS) {
			return c.json({ error: 'This couple already has 2 members' }, 409);
		}

		await db.insert(coupleMembers).values({
			coupleId: invite.coupleId,
			userId: user.id,
			role: 'partner_b',
		});

		await db
			.update(coupleInvites)
			.set({ acceptedBy: user.id })
			.where(eq(coupleInvites.id, invite.id));

		await db.insert(coupleEvents).values({
			coupleId: invite.coupleId,
			type: 'partner_joined',
			actorUserId: user.id,
			payload: { invitedBy: invite.createdBy },
		});

		// Best-effort: ensure both partners have a `people` row + graph vertex
		// (used by Fight Mode graph writes). Never blocks the accept flow.
		try {
			const { upsertPersonVertex } = await import('../lib/graph.js');
			for (const member of await getMembers(invite.coupleId)) {
				const existing = await db
					.select({ id: people.id })
					.from(people)
					.where(eq(people.userId, member.userId))
					.limit(1);
				if (existing.length === 0) {
					const inserted = await db
						.insert(people)
						.values({ userId: member.userId, canonicalName: member.name || 'Partner', relationshipType: 'partner' })
						.returning({ id: people.id, canonicalName: people.canonicalName });
					await upsertPersonVertex({ id: inserted[0].id, name: inserted[0].canonicalName, role: 'partner' });
				}
			}
		} catch (graphError) {
			console.warn('Fight graph/people setup after accept failed (non-fatal):', graphError);
		}

		const couple = await getCouple(invite.coupleId);
		const updatedMembers = await getMembers(invite.coupleId);

		return c.json({ couple, members: updatedMembers });
	} catch (error) {
		console.error('Error accepting invite:', error);
		return c.json({ error: 'Failed to accept invite' }, 500);
	}
});

/**
 * Rename the current user's couple
 * PATCH /api/couple
 * Body: { name: string }
 * 200 { couple } | 404 if not in a couple | 400 if name missing
 */
app.patch('/', async (c: Context<Env>) => {
	try {
		const user = c.get('user');
		if (!user) {
			return c.json({ error: 'Unauthorized' }, 401);
		}

		const membership = await getMembership(user.id);
		if (!membership) {
			return c.json({ error: 'You are not in a couple yet' }, 404);
		}

		const body = await c.req.json().catch(() => ({}) as any);
		const name = typeof body?.name === 'string' ? body.name.trim() : '';
		if (!name) {
			return c.json({ error: 'Name is required' }, 400);
		}

		const updatedCouples = await db
			.update(couples)
			.set({ name, updatedAt: new Date().toISOString() })
			.where(eq(couples.id, membership.coupleId))
			.returning();

		return c.json({ couple: updatedCouples[0] });
	} catch (error) {
		console.error('Error renaming couple:', error);
		return c.json({ error: 'Failed to rename couple' }, 500);
	}
});

/**
 * Leave the current couple
 * DELETE /api/couple/leave
 * 200 { success: true } | 404 if not in a couple.
 * Open invites are invalidated; an empty couple is deleted (cascades).
 */
app.delete('/leave', async (c: Context<Env>) => {
	try {
		const user = c.get('user');
		if (!user) {
			return c.json({ error: 'Unauthorized' }, 401);
		}

		const membership = await getMembership(user.id);
		if (!membership) {
			return c.json({ error: 'You are not in a couple' }, 404);
		}

		const coupleId = membership.coupleId;

		await db.delete(coupleMembers).where(eq(coupleMembers.id, membership.id));

		// Invalidate the couple's open invites when a member leaves
		await db.delete(coupleInvites).where(and(
			eq(coupleInvites.coupleId, coupleId),
			isNull(coupleInvites.acceptedBy),
		));

		// If nobody is left, delete the couple (cascades to members/invites/sessions/events)
		const remaining = await db
			.select({ id: coupleMembers.id })
			.from(coupleMembers)
			.where(eq(coupleMembers.coupleId, coupleId))
			.limit(1);
		if (remaining.length === 0) {
			await db.delete(couples).where(eq(couples.id, coupleId));
		}

		return c.json({ success: true });
	} catch (error) {
		console.error('Error leaving couple:', error);
		return c.json({ error: 'Failed to leave couple' }, 500);
	}
});

export default app;
