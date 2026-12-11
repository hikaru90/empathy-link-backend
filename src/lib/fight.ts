/**
 * Fight Mode engine: phase state machine state + mediator/coach/analysis LLM calls.
 *
 * The session state lives in coupleSessions.state (jsonb) and is server-authoritative:
 *   {
 *     topic: string|null, topics: string[],
 *     startedAt, minCoolUntil,
 *     readiness: {<userId>: boolean},
 *     coaching: {<userId>: {messages: [{role, content}], draft, draftShared, skipped}},
 *     mediation: {floor: 'a'|'b'|null, round, mirrorPending, turns: [...], parked: [...]},
 *     agreements: [{id, text, confirmedBy: string[]}],
 *     analysis: any
 *   }
 * Roles 'a' = session creator, 'b' = other partner (map by comparing to session.createdBy).
 */

import { MODEL_CHAT, chatComplete, chatCompleteJson } from './llm.js';

export type FightPhase = 'cool_down' | 'einzelcoaching' | 'mediation' | 'repair' | 'completed' | 'cancelled';
export type Side = 'a' | 'b';

export interface CoachingState {
	messages: Array<{ role: 'user' | 'assistant'; content: string }>;
	draft: string | null;
	draftShared: boolean;
	skipped: boolean;
}

export interface MediationTurn {
	by: Side | 'mediator';
	kind: 'statement' | 'translation' | 'mirror' | 'system' | 'topic';
	text: string;
	meta?: any;
	at: string;
}

export interface MediationState {
	floor: Side | null;
	round: number;
	mirrorPending: boolean;
	turns: MediationTurn[];
	parked: Array<{ topic: string; at: string }>;
}

export interface Agreement {
	id: string;
	text: string;
	confirmedBy: string[];
}

export interface FightState {
	topic: string | null;
	topics: string[];
	startedAt: string;
	minCoolUntil: string;
	readiness: Record<string, boolean>;
	coaching: Record<string, CoachingState>;
	mediation: MediationState;
	agreements: Agreement[];
	analysis: any;
}

export const COOL_DOWN_MS = 15 * 60 * 1000;
export const PAUSE_COOL_MS = 10 * 60 * 1000;

export function createFightState(topic: string | null): FightState {
	const now = new Date().toISOString();
	return {
		topic,
		topics: [],
		startedAt: now,
		minCoolUntil: new Date(Date.now() + COOL_DOWN_MS).toISOString(),
		readiness: {},
		coaching: {},
		mediation: { floor: null, round: 1, mirrorPending: false, turns: [], parked: [] },
		agreements: [],
		analysis: null,
	};
}

function emptyCoaching(): CoachingState {
	return { messages: [], draft: null, draftShared: false, skipped: false };
}

export function getCoaching(state: FightState, userId: string): CoachingState {
	if (!state.coaching[userId]) state.coaching[userId] = emptyCoaching();
	return state.coaching[userId];
}

// ---------------------------------------------------------------------------
// LLM: Einzelcoaching
// ---------------------------------------------------------------------------

/** German self-empathy coach for the private pre-mediation coaching phase. */
export async function coachReply(opts: {
	userId: string;
	topic: string | null;
	messages: Array<{ role: 'user' | 'assistant'; content: string }>;
	message: string;
}): Promise<string> {
	const system = [
		'Du bist ein einfühlsamer Selbstmitgefühl-Coach für einen Partner in einem Paarkonflikt (Einzelcoaching, privat).',
		'Hilf der Person, hinter ihrer Wut Beobachtung, Gefühl, Bedürfnis und Bitte zu finden (Gewaltfreie Kommunikation).',
		'Validiere zuerst das Gefühl, bewerte niemals und ergreife niemals Partei. Antworte auf Deutsch, du-Form.',
		'Maximal ca. 120 Wörter, stelle am Ende genau eine Frage.',
		opts.topic ? `Aktuelles Konfliktthema: "${opts.topic}".` : '',
	].filter(Boolean).join(' ');

	const result = await chatComplete({
		model: MODEL_CHAT,
		temperature: 0.7,
		context: 'fight_coaching',
		userId: opts.userId,
		messages: [
			{ role: 'system', content: system },
			...opts.messages.slice(-12),
			{ role: 'user', content: opts.message },
		],
	});
	return result.text.trim();
}

// ---------------------------------------------------------------------------
// LLM: Mediator translation
// ---------------------------------------------------------------------------

export interface TranslationResult {
	mediatorMessage: string;
	observation: string;
	feeling: string;
	need: string;
	request: string;
	escalation: 'low' | 'elevated' | 'high';
	suggestPause: boolean;
	newTopics: string[];
}

const TRANSLATION_SCHEMA = {
	type: 'object',
	properties: {
		mediatorMessage: { type: 'string' },
		observation: { type: 'string' },
		feeling: { type: 'string' },
		need: { type: 'string' },
		request: { type: 'string' },
		escalation: { type: 'string', enum: ['low', 'elevated', 'high'] },
		suggestPause: { type: 'boolean' },
		newTopics: { type: 'array', items: { type: 'string' } },
	},
	required: ['mediatorMessage', 'observation', 'feeling', 'need', 'request', 'escalation', 'suggestPause', 'newTopics'],
} as const;

/**
 * Translate a raw statement from the speaker into NVC + a warm mediator paraphrase
 * addressed to both partners. Symmetric third party, never judges who is right.
 */
export async function translateTurn(opts: {
	userId: string;
	speakerName: string;
	otherName: string;
	topic: string | null;
	rawMessage: string;
	recentTurns: MediationTurn[];
	draft?: string | null;
}): Promise<TranslationResult> {
	const system = [
		'Du bist ein symmetricher Mediator zwischen zwei Partnern. Du urteilst niemals, wer recht hat, und ergreifst keine Partei.',
		'Aufgabe: übersetze die rohen Worte des Sprechers in Gewaltfreie Kommunikation:',
		'- observation: Beobachtung ohne Bewertung, feeling: Gefühl, need: Bedürfnis, request: optionale Bitte (je 1 kurzer Satz, Deutsch).',
		'- mediatorMessage: kurze, warme Zusammenfassung an BEIDE gerichtet, Formulierung z.B. „Was ich gehört habe: … Ich höre heraus, dass dir X wichtig ist — stimmt das?" — maximal 80 Wörter.',
		'- escalation: \'low\' | \'elevated\' | \'high\' je nach Ton, Länge, Beleidigungen.',
		'- suggestPause: true, wenn escalation \'high\' ist.',
		'- newTopics: maximal 2 kurze Konfliktthemen, die der Sprecher anspricht und die NICHT das aktuelle Thema sind (sonst leeres Array).',
		opts.topic ? `Aktuelles Thema: "${opts.topic}".` : 'Kein aktuelles Thema — freies Thema.',
		'Alle Texte auf Deutsch, du-Form, paarneutral.',
	].join('\n');

	const userPayload: Record<string, unknown> = {
		speakerName: opts.speakerName,
		otherName: opts.otherName,
		topic: opts.topic,
		rawMessage: opts.rawMessage,
		recentTurns: opts.recentTurns.slice(-8).map((t) => ({ by: t.by, kind: t.kind, text: t.text })),
	};
	if (opts.draft) {
		userPayload.draft = opts.draft; // shared draft — context for the translation only
	}

	const parsed = await chatCompleteJson<TranslationResult>({
		model: MODEL_CHAT,
		temperature: 0.4,
		context: 'fight_mediation',
		userId: opts.userId,
		jsonSchema: { name: 'fight_translation', schema: TRANSLATION_SCHEMA as any, strict: false },
		messages: [
			{ role: 'system', content: system },
			{ role: 'user', content: JSON.stringify(userPayload) },
		],
	});

	const escalation = ['low', 'elevated', 'high'].includes(parsed.escalation)
		? parsed.escalation
		: 'low';
	return {
		mediatorMessage: String(parsed.mediatorMessage || ''),
		observation: String(parsed.observation || ''),
		feeling: String(parsed.feeling || ''),
		need: String(parsed.need || ''),
		request: String(parsed.request || ''),
		escalation: escalation as TranslationResult['escalation'],
		suggestPause: escalation === 'high' ? true : Boolean(parsed.suggestPause),
		newTopics: Array.isArray(parsed.newTopics)
			? parsed.newTopics.filter((t) => typeof t === 'string' && t.trim()).slice(0, 2)
			: [],
	};
}

/** Short German mediator intro: rules of the room. */
export function mediatorIntroTurns(now: string): MediationTurn[] {
	return [{
		by: 'mediator',
		kind: 'system',
		text: 'Willkommen in der Mediation. Die Regeln des Raums: Ihr sprecht frei — ich übersetze, was gehört wurde. Vor dem Wechsel wird gespiegelt: die andere Person fasst zusammen, was sie gehört hat. Ihr könnt jederzeit eine Pause machen. Wir bleiben bei einem Thema.',
		at: now,
	}];
}

// ---------------------------------------------------------------------------
// LLM: completion analysis
// ---------------------------------------------------------------------------

export interface FightAnalysis {
	summary: string;
	needsA: string[];
	needsB: string[];
	heard: string;
	escalationNote: string | null;
}

const ANALYSIS_SCHEMA = {
	type: 'object',
	properties: {
		summary: { type: 'string' },
		needsA: { type: 'array', items: { type: 'string' } },
		needsB: { type: 'array', items: { type: 'string' } },
		heard: { type: 'string' },
		escalationNote: { type: ['string', 'null'] },
	},
	required: ['summary', 'needsA', 'needsB', 'heard', 'escalationNote'],
} as const;

/** Analyze the finished mediation: summary, needs per side, what each side heard. */
export async function analyzeFight(opts: {
	coupleId: string;
	topic: string | null;
	turns: MediationTurn[];
	agreements: Agreement[];
}): Promise<FightAnalysis> {
	const system = [
		'Du analysierst eine abgeschlossene Paar-Mediation. Deutsch, sachlich-warm, du-Form, paarneutral, keine Parteinahme.',
		'- summary: maximale 80 Wörter.',
		'- needsA / needsB: Bedürfnisse, die Seite A bzw. B geäußert haben (kurze Begriffe).',
		'- heard: was jede Seite gehört/verstanden hat, maximale 80 Wörter.',
		'- escalationNote: kurze Anmerkung zum Eskalationsverlauf oder null.',
	].join('\n');

	const parsed = await chatCompleteJson<FightAnalysis>({
		model: MODEL_CHAT,
		temperature: 0.4,
		context: 'fight_analysis',
		userId: opts.coupleId,
		jsonSchema: { name: 'fight_analysis', schema: ANALYSIS_SCHEMA as any, strict: false },
		messages: [
			{ role: 'system', content: system },
			{
				role: 'user',
				content: JSON.stringify({
					topic: opts.topic,
					turns: opts.turns.map((t) => ({ by: t.by, kind: t.kind, text: t.text })),
					agreements: opts.agreements.map((a) => ({ text: a.text, confirmedBy: a.confirmedBy.length })),
				}),
			},
		],
	});

	return {
		summary: String(parsed.summary || ''),
		needsA: Array.isArray(parsed.needsA) ? parsed.needsA.map(String).slice(0, 8) : [],
		needsB: Array.isArray(parsed.needsB) ? parsed.needsB.map(String).slice(0, 8) : [],
		heard: String(parsed.heard || ''),
		escalationNote: parsed.escalationNote == null ? null : String(parsed.escalationNote),
	};
}
