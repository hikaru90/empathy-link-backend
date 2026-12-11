/**
 * AI-powered analysis and memory extraction tools
 * Adapted from empathy-link to use PostgreSQL instead of PocketBase
 */

import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import {
	analyses as analysesTable,
	chats as chatsTable,
	feelings as feelingsTable,
	needs as needsTable,
	people as peopleTable,
	user as userTable
} from '../../drizzle/schema.js';
import { decryptChatHistory, type HistoryEntry } from './encryption.js';
import { getExpiryDate, classifyMemoryType } from './memory.js';
import { searchNVCKnowledge, type NVCKnowledgeEntry } from './nvc-knowledge.js';
import { chatCompleteJson, MODEL_CHAT, MODEL_FAST } from './llm.js';
import { generateEmbedding } from './embeddings.js';
import {
	linkMemoryToNeed,
	linkMemoryToPerson,
	upsertLink,
	upsertNeedVertex,
	upsertPersonVertex,
	type LinkKind
} from './graph.js';

const db = drizzle(process.env.DATABASE_URL!);

// Type definitions for analysis response
export interface AnalysisResponse {
	emotionalShift: string;
	iStatementMuscle: number;
	clarityOfAsk: string;
	empathyAttempt: boolean;
	feelingVocabulary: number;
	dailyWin: string;
	title: string;
	observation: string;
	feelings: string[];
	needs: string[];
	request: string;
}

// Type definitions for memory extraction
export interface NewPersonExtraction {
	name: string;
	relationshipType: string;
}

export interface RelationshipExtraction {
	personA: string;
	personB: string;
	kind: string;
	note: string;
}

export interface MemoryExtraction {
	aspectType: 'identity' | 'emotion' | 'relationship' | 'value';
	key: string;
	value: string;
	confidence: 'speculative' | 'likely' | 'certain';
	personName?: string | null;
	/** Id of a known person (matched via the BEKANNTE PERSONEN list); empty string if not resolvable/not applicable. */
	personId?: string;
	/** A person not yet known to the system; null if not applicable. */
	newPerson?: NewPersonExtraction | null;
	/** Needs the user explicitly expresses in this memory (validated against the needs table). */
	needs?: string[];
}

// Type definitions for NVC component extraction from individual messages
export interface NVCMessageExtraction {
	observation: string | null;
	feelings: string[];
	needs: string[];
	request: string | null;
}

/**
 * Flexible matching function for feelings/needs validation
 * Handles cases where AI splits comma-separated entries (e.g., "Würdigung, Wertschätzung" -> ["Würdigung", "Wertschätzung"])
 */
function findFlexibleMatch<T extends { nameDE: string }>(
	extracted: string,
	records: T[]
): T | undefined {
	const extractedLower = extracted.toLowerCase().trim();

	// 1. Try exact match first
	let match = records.find(r => r.nameDE.toLowerCase() === extractedLower);
	if (match) return match;

	// 2. Try matching if database entry contains the extracted value (or vice versa)
	// This handles cases like: DB has "Wertschätzung, Würdigung", extracted is "Würdigung"
	match = records.find(r => {
		const dbNameLower = r.nameDE.toLowerCase();
		// Check if DB entry contains extracted value or extracted contains DB entry
		return dbNameLower.includes(extractedLower) || extractedLower.includes(dbNameLower);
	});
	if (match) return match;

	// 3. Handle comma-separated values: split DB entries and check if any part matches
	// This handles cases where DB has "Wertschätzung, Würdigung" and we extract "Würdigung"
	match = records.find(r => {
		const dbParts = r.nameDE.toLowerCase().split(',').map(p => p.trim());
		return dbParts.includes(extractedLower);
	});
	if (match) return match;

	return undefined;
}

/**
 * Extract NVC components (observation, feelings, needs, request) from a single user message
 * Uses the fast model and validates against database
 */
export async function extractNVCFromMessage(
	message: string,
	locale: string = 'de'
): Promise<NVCMessageExtraction> {
	console.log('🔍 Extracting NVC components from message:', message.substring(0, 50) + '...');

	try {
		// Fetch feelings and needs lists from database for validation
		const feelingsRecords = await db.select().from(feelingsTable);
		const needsRecords = await db.select().from(needsTable);

		// Convert to German names for the prompt
		const feelingsList = feelingsRecords
			.map((f) => f.nameDE)
			.filter(Boolean)
			.join(', ');
		const needsList = needsRecords
			.map((n) => n.nameDE)
			.filter(Boolean)
			.join(', ');

		// Create response schema for NVC extraction
		const responseSchema = {
			type: 'object',
			properties: {
				observation: {
					type: 'string',
					description: 'ONLY extract if user explicitly stated a factual observation without evaluation. Leave EMPTY if not explicitly named. Must be NVC-compliant: factual, without judgment or interpretation.'
				},
				feelings: {
					type: 'array',
					items: { type: 'string' },
					description: `ONLY extract feelings explicitly named by the user from this list: ${feelingsList}. Return EMPTY array if no feelings were explicitly stated. Do NOT guess or infer. Feelings must match NVC definition: emotions that arise from needs being met or unmet.`
				},
				needs: {
					type: 'array',
					items: { type: 'string' },
					description: `ONLY extract needs explicitly named by the user from this list: ${needsList}. Return EMPTY array if no needs were explicitly stated. Do NOT guess or infer. Needs must match NVC definition: universal human needs (not strategies or wants).`
				},
				request: {
					type: 'string',
					description: 'ONLY extract if user explicitly formulated a request (actionable, specific). Leave EMPTY if no explicit request was stated. Must be NVC-compliant: clear, doable, without demand.'
				}
			},
			required: ['observation', 'feelings', 'needs', 'request'],
			additionalProperties: false
		};

		// Create system instruction
		const systemInstruction = `Du bist ein Experte für Gewaltfreie Kommunikation (GFK) und analysierst einzelne Nachrichten, um NVC-Komponenten zu extrahieren.

**GFK-DEFINITIONEN:**

**Beobachtung (Observation):**
- Sachliche Beschreibung ohne Bewertung, Interpretation oder Urteil
- Beispiel: "Du hast gestern Abend nicht auf meine Nachricht geantwortet" (Beobachtung)
- NICHT: "Du ignorierst mich" (Bewertung)

**Gefühle (Feelings):**
- Emotionen, die aus erfüllten oder unerfüllten Bedürfnisse entstehen
- MÜSSEN aus dieser Liste stammen: ${feelingsList}
- Beispiel: "traurig", "frustriert", "erfreut", "ängstlich"
- NICHT: "betrogen gefühlt" (ist eine Bewertung, kein Gefühl)

**Bedürfnisse (Needs):**
- Universelle menschliche Bedürfnisse (nicht Strategien oder Wünsche)
- MÜSSEN aus dieser Liste stammen: ${needsList}
- Beispiel: "Verbindung", "Verständnis", "Autonomie", "Respekt"
- NICHT: "dass du mir zuhörst" (ist eine Strategie, kein Bedürfnis)

**Bitte (Request):**
- Konkrete, umsetzbare Bitte ohne Forderung
- Beispiel: "Könntest du mir heute Abend zuhören?"
- NICHT: "Du musst mir zuhören" (ist eine Forderung)

**WICHTIGE REGELN:**
- Extrahiere NUR explizit genannte Komponenten
- Errate oder interpretiere NICHT
- Wenn etwas nicht explizit genannt wurde, lasse das Feld leer oder gib ein leeres Array zurück
- Validiere Gefühle und Bedürfnisse gegen die gegebenen Listen
- Wenn ein Gefühl oder Bedürfnis nicht in der Liste ist, extrahiere es NICHT

Analysiere diese Nachricht und extrahiere nur die NVC-Komponenten, die der Nutzer EXPLIZIT genannt hat.`;

		const parsed = await chatCompleteJson<NVCMessageExtraction>({
			model: MODEL_FAST,
			temperature: 0.2, // Lower temperature for more consistent extraction
			maxTokens: 1024,
			context: 'nvc_extraction',
			jsonSchema: { name: 'nvc_extraction', schema: responseSchema },
			messages: [
				{ role: 'system', content: systemInstruction },
				{ role: 'user', content: `Analysiere diese Nachricht und extrahiere NVC-Komponenten:\n\n"${message}"` }
			]
		});

		// Validate feelings against database
		const validFeelings: string[] = [];
		if (Array.isArray(parsed.feelings)) {
			for (const feeling of parsed.feelings) {
				const matchedFeeling = findFlexibleMatch(feeling, feelingsRecords);
				if (matchedFeeling) {
					validFeelings.push(matchedFeeling.nameDE);
				} else {
					console.warn(`⚠️ Invalid feeling extracted: "${feeling}" - not in database`);
				}
			}
		}

		// Validate needs against database
		const validNeeds: string[] = [];
		if (Array.isArray(parsed.needs)) {
			for (const need of parsed.needs) {
				const matchedNeed = findFlexibleMatch(need, needsRecords);
				if (matchedNeed) {
					validNeeds.push(matchedNeed.nameDE);
				} else {
					console.warn(`⚠️ Invalid need extracted: "${need}" - not in database`);
				}
			}
		}

		const extraction: NVCMessageExtraction = {
			observation: parsed.observation && parsed.observation.trim() ? parsed.observation.trim() : null,
			feelings: validFeelings,
			needs: validNeeds,
			request: parsed.request && parsed.request.trim() ? parsed.request.trim() : null
		};

		console.log('✅ NVC extraction result:', {
			hasObservation: !!extraction.observation,
			feelingsCount: extraction.feelings.length,
			needsCount: extraction.needs.length,
			hasRequest: !!extraction.request
		});

		return extraction;

	} catch (error) {
		console.error('❌ Error extracting NVC components:', error);
		// Return empty extraction on error
		return {
			observation: null,
			feelings: [],
			needs: [],
			request: null
		};
	}
}

/**
 * Analyze a chat conversation using AI
 * Extracts emotional patterns, NVC components, and provides insights
 */
export async function analyzeChat(
	chatId: string,
	userId: string,
	locale: string = 'de'
): Promise<{ id: string; analysis: AnalysisResponse }> {
	console.log('🔍 Starting chat analysis for chat:', chatId, 'user:', userId);

	try {
		// 1. Fetch the chat history from database
		const chatRecords = await db
			.select()
			.from(chatsTable)
			.where(and(eq(chatsTable.id, chatId), eq(chatsTable.userId, userId)))
			.limit(1);

		if (chatRecords.length === 0) {
			throw new Error('Chat not found');
		}

		const chat = chatRecords[0];

		// 2. Decrypt chat history
		const historyJson = chat.history;
		if (!historyJson) {
			throw new Error('Chat has no history');
		}

		const encryptedHistory = JSON.parse(historyJson) as HistoryEntry[];
		const history = decryptChatHistory(encryptedHistory);

		// 3. Fetch feelings and needs lists from database
		const feelingsRecords = await db.select().from(feelingsTable);
		const needsRecords = await db.select().from(needsTable);

		// Convert to German names for the prompt
		const feelingsList = feelingsRecords
			.map((f) => f.nameDE)
			.filter(Boolean)
			.join(', ');
		const needsList = needsRecords
			.map((n) => n.nameDE)
			.filter(Boolean)
			.join(', ');

		// 4. Filter messages (exclude path markers and hidden messages)
		const filteredHistory = history
			.filter((entry) => !entry.pathMarker && !entry.hidden)
			.map((entry) => `${entry.role === 'user' ? 'User' : 'Model'}: ${entry.parts[0]?.text || ''}`)
			.join('\n\n');

		// 5. Create structured response schema
		const responseSchema = {
			type: 'object',
			properties: {
				emotionalShift: {
					type: 'string',
					description: 'Brief description of emotional journey (max 100 words)'
				},
				iStatementMuscle: {
					type: 'number',
					description: 'Percentage of I-statements vs You-statements (0-100)'
				},
				clarityOfAsk: {
					type: 'string',
					enum: ['Unspezifisch', 'Vage', 'Spezifisch & Umsetzbar'],
					description: 'Clarity of user requests'
				},
				empathyAttempt: {
					type: 'boolean',
					description: 'Whether user tried to understand other perspective'
				},
				feelingVocabulary: {
					type: 'number',
					description: 'Count of distinct feeling words used'
				},
				dailyWin: {
					type: 'string',
					description: 'Encouraging statement for the user (max 50 words)'
				},
				title: {
					type: 'string',
					description: 'Session title (max 10 words)'
				},
				observation: {
					type: 'string',
					description: 'ONLY extract if user explicitly stated an observation. Leave EMPTY if not explicitly named. NVC-compliant factual observation (max 150 words)'
				},
				feelings: {
					type: 'array',
					items: { type: 'string' },
					description: 'ONLY extract feelings explicitly named by the user from the provided list. Return EMPTY array if no feelings were explicitly stated. Do NOT guess or infer.'
				},
				needs: {
					type: 'array',
					items: { type: 'string' },
					description: 'ONLY extract needs explicitly named by the user from the provided list. Return EMPTY array if no needs were explicitly stated. Do NOT guess or infer.'
				},
				request: {
					type: 'string',
					description: 'ONLY extract if user explicitly formulated a request. Leave EMPTY if no explicit request was stated. Clearest actionable request (max 100 words)'
				}
			},
			required: [
				'emotionalShift',
				'iStatementMuscle',
				'clarityOfAsk',
				'empathyAttempt',
				'feelingVocabulary',
				'dailyWin',
				'title',
				'observation',
				'feelings',
				'needs',
				'request'
			],
			additionalProperties: false
		};

		// 6. Create system instruction
		const systemInstruction = `Du bist ein Experte für Gewaltfreie Kommunikation (GFK) und analysierst Gespräche.

Analysiere das folgende Gespräch und extrahiere:
- Emotionale Entwicklung (emotionalShift)
- Verhältnis von Ich- zu Du-Aussagen in % (iStatementMuscle)
- Klarheit der Bitten (clarityOfAsk): "Unspezifisch", "Vage", oder "Spezifisch & Umsetzbar"
- Empathie-Versuch (empathyAttempt): Hat die Person versucht, die Perspektive des anderen zu verstehen?
- Anzahl verschiedener Gefühlswörter (feelingVocabulary)
- Ermutigende Aussage (dailyWin): Kurze positive Rückmeldung
- Titel der Sitzung (title): Kurze Zusammenfassung

WICHTIG - Nur explizit genannte Elemente extrahieren:
- Du redest direkt mit dem Nutzer. Verwende also keine ausdrücke wie "der Nutzer" oder "die Person". Verwende "du" oder "dich" oder "dir" statt "der Nutzer" oder "die Person".
- Beobachtung (observation): NUR extrahieren, wenn der Nutzer explizit eine Beobachtung formuliert hat (z.B. "Ich beobachte, dass...", "Was passiert ist..."). Falls keine explizite Beobachtung genannt wurde, lasse dieses Feld LEER.
- Gefühle (feelings): NUR Gefühlswörter extrahieren, die der Nutzer EXPLIZIT verwendet oder benannt hat (aus dieser Liste: ${feelingsList}). Errate oder schließe KEINE Gefühle ab, die nicht direkt im Text genannt wurden. Falls keine Gefühle explizit genannt wurden, gib ein LEERES Array zurück.
- Bedürfnisse (needs): NUR Bedürfnisse extrahieren, die der Nutzer EXPLIZIT genannt hat (aus dieser Liste: ${needsList}). Errate oder schließe KEINE Bedürfnisse ab, die nicht direkt im Text erwähnt wurden. Falls keine Bedürfnisse explizit genannt wurden, gib ein LEERES Array zurück.
- Bitte (request): NUR extrahieren, wenn der Nutzer explizit eine Bitte formuliert hat (z.B. "Ich bitte dich...", "Könntest du...", "Ich wünsche mir..."). Falls keine explizite Bitte genannt wurde, lasse dieses Feld LEER.

KRITISCH: Errate oder interpretiere NICHT. Extrahiere NUR das, was der Nutzer wörtlich gesagt hat. Wenn etwas nicht explizit genannt wurde, lasse das Feld leer oder gib ein leeres Array zurück.

Analysiere in deutscher Sprache und gib die Werte als JSON zurück.`;

		// 7. Send structured analysis request
		console.log('📤 Sending analysis request...');

		const analysisData = await chatCompleteJson<AnalysisResponse>({
			model: MODEL_CHAT,
			temperature: 0.3,
			maxTokens: 8192,
			userId,
			context: 'chat_analysis',
			jsonSchema: { name: 'chat_analysis', schema: responseSchema },
			messages: [
				{ role: 'system', content: systemInstruction },
				{ role: 'user', content: `Bitte analysiere dieses Gespräch:\n\n${filteredHistory}` }
			]
		});

		// Normalize feelings/needs to arrays (model may return null or omit)
		if (!Array.isArray(analysisData.feelings)) {
			analysisData.feelings = [];
		}
		if (!Array.isArray(analysisData.needs)) {
			analysisData.needs = [];
		}

		// Validate feelings and needs against database using flexible matching
		const validFeelings: string[] = [];
		for (const feeling of analysisData.feelings) {
			const matchedFeeling = findFlexibleMatch(feeling, feelingsRecords);
			if (matchedFeeling) {
				validFeelings.push(matchedFeeling.nameDE);
			} else {
				console.warn(`⚠️ Invalid feeling in analysis: "${feeling}" - not in database`);
			}
		}
		analysisData.feelings = validFeelings;

		const validNeeds: string[] = [];
		for (const need of analysisData.needs) {
			const matchedNeed = findFlexibleMatch(need, needsRecords);
			if (matchedNeed) {
				validNeeds.push(matchedNeed.nameDE);
			} else {
				console.warn(`⚠️ Invalid need in analysis: "${need}" - not in database`);
			}
		}
		analysisData.needs = validNeeds;

		// Normalize empty observation/request to null for consistent storage
		const observation = analysisData.observation?.trim() || null;
		const request = analysisData.request?.trim() || null;

		console.log('✅ Analysis complete:', analysisData.title);

		// 9. Save analysis to database
		const analysisRecord = await db
			.insert(analysesTable)
			.values({
				id: crypto.randomUUID(),
				userId,
				chatId,
				title: analysisData.title,
				observation,
				feelings: JSON.stringify(analysisData.feelings),
				needs: JSON.stringify(analysisData.needs),
				request,
				emotionalShift: analysisData.emotionalShift,
				iStatementMuscle: analysisData.iStatementMuscle,
				clarityOfAsk: analysisData.clarityOfAsk,
				empathyAttempt: analysisData.empathyAttempt,
				feelingVocabulary: analysisData.feelingVocabulary,
				dailyWin: analysisData.dailyWin
			})
			.returning();

		// 10. Update chat record to mark as analyzed
		await db
			.update(chatsTable)
			.set({
				analyzed: true,
				analysisId: analysisRecord[0].id,
				updated: new Date().toISOString()
			})
			.where(eq(chatsTable.id, chatId));

		console.log('💾 Analysis saved with ID:', analysisRecord[0].id);

		// 11. Generate and store inspirational quote - SIMPLE VERSION
		console.log('🎯 Selecting quote for user:', userId);

		try {
			// Use AI to select the most appropriate quote from the backlog
			const quoteSystemInstruction = `Du bist ein Experte für Gewaltfreie Kommunikation und hilfst dabei, das passendste inspirierende Zitat aus einer Liste auszuwählen.

Deine Aufgabe:
- Analysiere die gegebenen Gefühle, Bedürfnisse und Gesprächsthemen der Person
- Wähle das Zitat aus der Liste, das am besten zu ihrer aktuellen Situation passt
- Das Zitat soll besonders relevant für ihre aktuellen Bedürfnisse und Gefühle sein
- WICHTIG: Wähle unterschiedliche Zitate - vermeide es, immer das erste oder dasselbe Zitat zu wählen
- Wähle aus dem VOLLSTÄNDIGEN Bereich von 0 bis ${QUOTE_BACKLOG.length - 1}
- Gib die Nummer des Zitats zurück (0-indexiert)

Antworte mit einem JSON-Objekt im Format: {"quoteIndex": <zahl>} wobei <zahl> zwischen 0 und ${QUOTE_BACKLOG.length - 1} liegt.`;

			// Format quote list for the prompt
			const quotesList = QUOTE_BACKLOG.map((q, idx) => `${idx}. "${q.quote}" (${q.author})`).join('\n');

			const quotePrompt = `Person hat gerade dieses Gespräch gehabt:

Titel: "${analysisData.title}"
Gefühle: ${analysisData.feelings.join(', ')}
Bedürfnisse: ${analysisData.needs.join(', ')}

Verfügbare Zitate:
${quotesList}

Wähle die Nummer des Zitats, das am besten zu dieser Person und ihrer Situation passt.`;

			let quoteIndex: number;
			try {
				const quoteResult = await chatCompleteJson<{ quoteIndex: number }>({
					model: MODEL_FAST,
					temperature: 0.7, // Higher temperature for more variety in selection
					maxTokens: 200,
					userId,
					context: 'quote_selection',
					jsonSchema: {
						name: 'quote_selection',
						schema: {
							type: 'object',
							properties: { quoteIndex: { type: 'number' } },
							required: ['quoteIndex'],
							additionalProperties: false
						}
					},
					messages: [
						{ role: 'system', content: quoteSystemInstruction },
						{ role: 'user', content: quotePrompt }
					]
				});

				quoteIndex = Math.floor(Number(quoteResult.quoteIndex));
			} catch (quoteError) {
				console.error('❌ Quote selection failed, using random quote:', quoteError);
				quoteIndex = Math.floor(Math.random() * QUOTE_BACKLOG.length);
			}

			// Ensure index is within bounds
			if (quoteIndex < 0 || quoteIndex >= QUOTE_BACKLOG.length || isNaN(quoteIndex)) {
				console.warn(`⚠️ Invalid quote index ${quoteIndex}, using random quote`);
				quoteIndex = Math.floor(Math.random() * QUOTE_BACKLOG.length);
			}

			const selectedQuoteData = QUOTE_BACKLOG[quoteIndex];
			console.log(`✨ Selected quote #${quoteIndex} by ${selectedQuoteData.author}`);

			// Store quote and author as JSON
			const quoteJson = JSON.stringify({
				quote: selectedQuoteData.quote,
				author: selectedQuoteData.author
			});

			// Update user table DIRECTLY
			const updateResult = await db
				.update(userTable)
				.set({ inspirationalQuote: quoteJson })
				.where(eq(userTable.id, userId))
				.returning();

			if (updateResult.length === 0) {
				console.error(`❌ FAILED - Quote update returned no rows for user: ${userId}`);
			} else {
				console.log(`💾 Quote saved for user ${userId}`);
			}
		} catch (quoteError) {
			console.error('❌ Quote generation failed:', quoteError);
			throw quoteError; // Re-throw to see it in analyzeChat logs too
		}

		return {
			id: analysisRecord[0].id,
			analysis: analysisData
		};
	} catch (error) {
		console.error('❌ Error in analyzeChat:', error);
		throw error;
	}
}

// Predefined quote backlog for inspirational quotes
const QUOTE_BACKLOG = [
	{"quote": "Der Kern aller Wut ist ein Bedürfnis, das nicht erfüllt wird.", "author": "Marshall B. Rosenberg"},
	{"quote": "Menschen heilen von ihrem Schmerz, wenn sie eine authentische Verbindung zu einem anderen Menschen haben.", "author": "Marshall B. Rosenberg"},
	{"quote": "Deine Präsenz ist das wertvollste Geschenk, das du einem anderen machen kannst.", "author": "Marshall B. Rosenberg"},
	{"quote": "Worte können Fenster sein oder Mauern.", "author": "Marshall B. Rosenberg"},
	{"quote": "Wenn wir unsere Bedürfnisse aussprechen, steigt die Chance, dass unsere Bitten erfüllt werden.", "author": "Marshall B. Rosenberg"},
	{"quote": "Es gibt einen Ort jenseits von richtig und falsch. Dort begegnen wir uns.", "author": "Rumi (häufig im GFK-Kontext zitiert)"},
	{"quote": "Freiheit ist die Fähigkeit, eine Pause zu machen zwischen Auslöser und Reaktion.", "author": "Viktor E. Frankl (oft in GFK-Seminaren zitiert)"},
	{"quote": "Intellektuelles Verständnis blockiert Empathie.", "author": "Marshall B. Rosenberg"},
	{"quote": "Mit unerfüllten Bedürfnissen in Kontakt zu kommen, ist wichtig für den Heilungsprozess.", "author": "Marshall B. Rosenberg"},
	{"quote": "Wenn wir den Menschen unsere Bedürfnisse nicht mitteilen, ist es viel unwahrscheinlicher, dass sie erfüllt werden.", "author": "Marshall B. Rosenberg"},
	{"quote": "Willst du Recht haben oder glücklich sein? Beides geht nicht.", "author": "Marshall B. Rosenberg"},
	{"quote": "Es sind nie die Tatsachen, die uns beunruhigen, es sind immer unsere eigenen Bewertungen.", "author": "Marshall B. Rosenberg"},
	{"quote": "Gefühle entstehen aus Bedürfnissen – nicht aus dem Verhalten anderer.", "author": "Marshall B. Rosenberg"},
	{"quote": "Wenn wir in Empathie hören, können wir die wahre Botschaft hinter Worten entdecken.", "author": "Marshall B. Rosenberg"},
	{"quote": "Bitte ist das, was Verbindung schafft; Forderung schafft Reaktion.", "author": "GFK-Grundsatz"},
	{"quote": "Kritik offenbart ein unerfülltes Bedürfnis – nicht die Wahrheit über den anderen.", "author": "GFK-Lehrsatz"},
	{"quote": "Es gibt kein ‚falsch‘ in den Gefühlen – nur Hinweise darauf, welche Bedürfnisse berührt sind.", "author": "GFK-Perspektive"},
	{"quote": "Empathische Präsenz bedeutet: nicht zu urteilen, sondern zu erforschen, was im anderen lebendig ist.", "author": "Marshall B. Rosenberg"},
	{"quote": "Wenn du hörst, ohne zu bewerten, förderst du Verbindung.", "author": "GFK-Leitgedanke"},
	{"quote": "Verbinde dich zuerst mit dem Bedürfnis, dann mit der Strategie.", "author": "GFK-Leitgedanke"},
	{"quote": "Höre auf das Bedürfnis hinter der Forderung – dort liegt die Brücke zur Verbindung.", "author": "GFK-Grundgedanke"},
	{"quote": "Bitte formuliere Bitten klar, damit andere wissen, worum du bittest – nicht als Vorwurf.", "author": "GFK-Praxisregel"},
	{"quote": "Gewaltfreie Kommunikation beginnt mit Selbstempathie.", "author": "Marshall B. Rosenberg"},
	{"quote": "Ein ‚Nein‘ kann ehrlicher sein als ein ‚Ja‘, das aus falscher Höflichkeit entsteht.", "author": "GFK-Prinzip"},
	{"quote": "Die Beobachtung ohne Bewertung ist das stärkste Mittel gegen Schuldgefühle.", "author": "GFK-Praxis"},
	{"quote": "Empathie ist keine Technik, sondern eine Haltung des Herzens.", "author": "Marshall B. Rosenberg"},
	{"quote": "Dankbarkeit ist die Zutat, die Verbindung nährt.", "author": "GFK-Praxis"},
	{"quote": "Wut sagt: ‚Ich habe einen unerfüllten Wunsch – hilf mir, ihn sichtbar zu machen.‘", "author": "GFK-Interpretation"},
	{"quote": "Wenn wir urteilen, trennen wir; wenn wir fühlen und brauchen, verbinden wir.", "author": "Marshall B. Rosenberg"},
	{"quote": "Konflikte sind Chancen, unsere Bedürfnisse klarer zu sehen.", "author": "Marshall B. Rosenberg"},
	{"quote": "Es ist mutig, die eigenen Bedürfnisse laut auszusprechen.", "author": "GFK-Trainer*innen-Zitat"},
	{"quote": "Frage nach Bedürfnissen, bevor du nach Lösungen springst.", "author": "GFK-Empfehlung"},
	{"quote": "Wenn du jemandem empathisch zuhörst, gibst du ihm Raum, sich selbst zu erkennen.", "author": "GFK-Trainer*innen-Zitat"},
	{"quote": "Bitten ohne Druck öffnen Türen; Druck schließt sie.", "author": "GFK-Praxis"},
	{"quote": "Worte, die verbinden, sind so präzise wie möglich und so freundlich wie möglich.", "author": "GFK-Leitsatz"},
	{"quote": "Manchmal ist schweigendes Zuhören das tiefste Geschenk.", "author": "GFK-Trainer*innen-Zitat"},
	{"quote": "Achte auf die Bedürfnisse, nicht auf die Strategie – sonst löst du den Konflikt nicht nachhaltig.", "author": "GFK-Tipp"},
	{"quote": "Selbstmitgefühl ist die Grundlage, andere mitfühlend zu begegnen.", "author": "Marshall B. Rosenberg"},
	{"quote": "Eine Bitte ist erfolgreich, wenn beide Parteien lebensbejahende Bedürfnisse berücksichtigen.", "author": "GFK-Praxis"},
	{"quote": "Wenn wir urteilen, hören wir auf zu verstehen.", "author": "Marshall B. Rosenberg"},
	{"quote": "Konflikte verwandeln sich, wenn wir Gefühle und Bedürfnisse sprechen lassen statt Vorwürfe.", "author": "Marshall B. Rosenberg"},
	{"quote": "Erkenne erst die Bedürfnisse – dann entstehen kreative Lösungen.", "author": "GFK-Praxis"},
	{"quote": "Höre auf die Sehnsucht hinter den Worten und du findest Verbindung.", "author": "GFK-Trainer*innen-Zitat"},
	{"quote": "GFK heißt nicht, immer nett zu sein – es heißt ehrlich und verbindend zu sein.", "author": "Marshall B. Rosenberg"},
	{"quote": "Empathie für andere beginnt mit Klarheit über das eigene Erleben.", "author": "GFK-Prinzip"},
	{"quote": "Übung macht empathisch: Anfangs schwer, später befreiend.", "author": "GFK-Trainer*innen-Zitat"},
	{"quote": "Die Bereitschaft, verwundbar zu sein, schafft Vertrauen.", "author": "Marshall B. Rosenberg"},
	{"quote": "Beobachte ohne zu bewerten, fühle ohne zu verurteilen, bitte ohne zu fordern.", "author": "GFK-Kurzform"},
	{"quote": "Hinter jedem ‚Du hast…‘ steckt ein ‚Ich brauche…‘, wenn wir genau hinschauen.", "author": "GFK-Grundgedanke"},
	{"quote": "Verbundenheit wächst, wenn wir mitfühlend unsere Wünsche teilen und die des anderen hören.", "author": "GFK-Leitgedanke"}
];

// Allowed values for extracted person relationship types and graph link kinds
const VALID_RELATIONSHIP_TYPES = ['partner', 'family', 'friend', 'work', 'authority', 'other'];
const VALID_LINK_KINDS: LinkKind[] = ['tension', 'alliance', 'kinship', 'other'];

/**
 * Extract memories from unprocessed chats using AI
 * Creates embeddings and stores in PostgreSQL vector database
 */
export async function extractMemories(
	userId: string,
	locale: string = 'de',
	specificChatId?: string
): Promise<boolean> {
	console.log(`🧠 Extracting memories for user: ${userId}${specificChatId ? ` from chat: ${specificChatId}` : ''}`);

	try {
		// 1. Fetch chats for user
		let chatsToProcess;

		if (specificChatId) {
			// If specific chat ID is provided, fetch only that chat (regardless of memoryProcessed status)
			chatsToProcess = await db
				.select()
				.from(chatsTable)
				.where(and(eq(chatsTable.userId, userId), eq(chatsTable.id, specificChatId)));
		} else {
			// Otherwise, fetch all unprocessed chats
			chatsToProcess = await db
				.select()
				.from(chatsTable)
				.where(and(eq(chatsTable.userId, userId), eq(chatsTable.memoryProcessed, false)));
		}

		console.log('userChats found:', chatsToProcess.length);
		console.log('Chat IDs being processed:', chatsToProcess.map(chat => chat.id));

		if (chatsToProcess.length === 0) {
			console.log('No unprocessed chats found');
			return true;
		}

		// 2. Load the user's existing people (for entity resolution) and the needs list (for validation)
		const existingPeople = await db
			.select({
				id: peopleTable.id,
				canonicalName: peopleTable.canonicalName,
				aliases: peopleTable.aliases,
				relationshipType: peopleTable.relationshipType
			})
			.from(peopleTable)
			.where(eq(peopleTable.userId, userId));
		const needsRecords = await db.select().from(needsTable);
		const needsList = needsRecords
			.map((n) => n.nameDE)
			.filter(Boolean)
			.join(', ');
		const knownPeopleJson = JSON.stringify(
			existingPeople.map((p) => ({
				id: p.id,
				name: p.canonicalName,
				aliases: p.aliases ?? [],
				role: p.relationshipType
			}))
		);
		console.log(`👥 Known people for user: ${existingPeople.length}`);

		// Case-insensitive person lookup across canonical name and aliases
		const findKnownPerson = (name: string) => {
			const needle = (name || '').toLowerCase().trim();
			if (!needle) return undefined;
			return existingPeople.find((p) =>
				[p.canonicalName, ...(p.aliases || [])]
					.filter(Boolean)
					.some((variant) => variant.toLowerCase().trim() === needle)
			);
		};

		// Resolve a relationship endpoint (known person id OR person name) to a person id
		const resolvePersonRef = (ref: string): string | null => {
			const value = String(ref ?? '').trim();
			if (!value) return null;
			if (existingPeople.some((p) => p.id === value)) return value;
			return findKnownPerson(value)?.id ?? null;
		};

		// 3. Decrypt and concatenate all chat histories (matching empathy-link approach)
		const chatIds: string[] = [];

		const concatenatedHistory = chatsToProcess
			.map((chat) => {
				if (!chat.history) return '';

				const encryptedHistory = JSON.parse(chat.history) as HistoryEntry[];
				const decryptedHistory = decryptChatHistory(encryptedHistory);
				chatIds.push(chat.id);

				// JSON.stringify the decrypted history like empathy-link does
				return JSON.stringify(decryptedHistory);
			})
			.filter(Boolean)
			.join('\n');

		if (!concatenatedHistory) {
			console.log('ℹ️ concatenatedHistory is empty, skipping memory extraction');
			return true;
		}

		// 4. Create response schema for memory extraction
		// (schema root must be an object, so the memory array lives under "memories")
		const memorySchema = {
			type: 'object',
			properties: {
				memories: {
					type: 'array',
					items: {
						type: 'object',
						properties: {
							aspectType: {
								type: 'string',
								enum: ['identity', 'emotion', 'relationship', 'value'],
								description: 'Type of memory aspect'
							},
							key: {
								type: 'string',
								description: 'Memory heading/title'
							},
							value: {
								type: 'string',
								description: 'Memory content'
							},
							confidence: {
								type: 'string',
								enum: ['speculative', 'likely', 'certain'],
								description: 'Confidence level'
							},
							personName: {
								type: 'string',
								description: 'Name of the other person this memory refers to (empty string if not applicable)'
							},
							personId: {
								type: 'string',
								description: 'Id of a KNOWN person from the provided people list (matched by name or alias) if this memory is about them; empty string otherwise'
							},
							newPerson: {
								type: ['object', 'null'],
								properties: {
									name: {
										type: 'string',
										description: 'Name of a person NOT in the known people list'
									},
									relationshipType: {
										type: 'string',
										enum: ['partner', 'family', 'friend', 'work', 'authority', 'other'],
										description: 'Relationship of this person to the user'
									}
								},
								required: ['name', 'relationshipType'],
								additionalProperties: false,
								description: 'Set ONLY when the memory is about a person NOT in the known people list; null otherwise'
							},
							needs: {
								type: 'array',
								items: { type: 'string' },
								description: 'Needs the USER explicitly expresses in this memory, chosen ONLY from the provided needs list; empty array if none'
							}
						},
						required: ['aspectType', 'key', 'value', 'confidence', 'personName', 'personId', 'newPerson', 'needs'],
						additionalProperties: false
					}
				},
				relationships: {
					type: 'array',
					items: {
						type: 'object',
						properties: {
							personA: {
								type: 'string',
								description: 'Known person id OR newPerson name of the first person'
							},
							personB: {
								type: 'string',
								description: 'Known person id OR newPerson name of the second person'
							},
							kind: {
								type: 'string',
								enum: ['tension', 'alliance', 'kinship', 'other'],
								description: 'Kind of dynamic between the two people'
							},
							note: {
								type: 'string',
								description: 'Short note describing the dynamic (German)'
							}
						},
						required: ['personA', 'personB', 'kind', 'note'],
						additionalProperties: false
					},
					description: 'Person-to-person dynamics the conversation makes explicit; empty array if none'
				}
			},
			required: ['memories', 'relationships'],
			additionalProperties: false
		};

		// 5. Create system instruction for memory extraction (localized)
		const isGerman = (locale || '').toLowerCase().startsWith('de');
		const systemInstruction = isGerman
			? `Du bist Expert:in für Erinnerungsextraktion und analysierst Gespräche, um zentrale Aspekte über die Nutzerin/den Nutzer zu identifizieren.

	Extrahiere Erinnerungen in diesen Kategorien:
	- identity: Wer die Person ist (Rollen, Merkmale, Identitätsmarker, persönliche Eigenschaften, Hobbys, Vorlieben/Abneigungen)
	- emotion: Emotionale Muster, Auslöser, Bewältigungsstrategien, wie Gefühle verarbeitet werden
	- relationship: Informationen über ANDERE PERSONEN im Leben der Nutzerin/des Nutzers – Beziehungen zu Partnern, Familie, Freund:innen, Kolleg:innen, Konflikte mit anderen, Beziehungsdynamiken
	- value: Grundwerte, Prioritäten, Überzeugungen, was der Person wichtig ist, Prinzipien

	WICHTIGE UNTERSCHEIDUNGEN:
	- „Ich mag Bären“ → identity (es geht um die VORLIEBE DER PERSON)
	- „Mein Partner mag Bären“ → relationship (es geht um JEMAND ANDEREN)
	- „Ehrlichkeit ist mir wichtig“ → value (ein Grundsatz)
	- „Ich fühle mich ängstlich, wenn …“ → emotion (ein emotionales Muster)

	Formuliere alle Erinnerungen konsequent in der Ich-Perspektive ("Ich …"), niemals in der dritten Person.

	WICHTIG: Für JEDE Erinnerung MUSST du das Feld "personName" angeben. Wenn sich eine Erinnerung auf eine ANDERE Person bezieht (z. B. Partner:in, Freund:in, Kolleg:in), extrahiere den Namen dieser Person. Wenn kein Name genannt wird oder die Erinnerung sich auf mich selbst bezieht, setze "personName" auf eine leere Zeichenfolge (""). Das Feld "personName" ist PFLICHT und muss bei jeder Erinnerung vorhanden sein.

	Für jede Erinnerung:
	- aspectType: identity, emotion, relationship oder value
	- key: Eine kurze Überschrift für die Erinnerung
	- value: Der eigentliche Erinnerungsinhalt
	- confidence: speculative, likely oder certain
	- personName: Name der anderen Person, falls vorhanden, sonst leere Zeichenfolge
	- personId / newPerson: Personen-Auflösung, siehe unten
	- needs: explizit geäußerte Bedürfnisse des Nutzers, siehe unten

	BEKANNTE PERSONEN (bereits gespeicherte Personen des Nutzers, als JSON mit id, name, aliases, role):
	${knownPeopleJson}

	PERSONEN-AUFLÖSUNG (für JEDE Erinnerung):
	- Bestimme, um welche andere Person es in der Erinnerung geht.
	- Passt die Person zu einem Eintrag in BEKANNTE PERSONEN (Übereinstimmung über den Namen ODER einen Alias, Groß-/Kleinschreibung egal), setze "personId" auf die id dieses Eintrags und "newPerson" auf null.
	- Ist die Person NICHT bekannt, setze "personId" auf "" und gib "newPerson" an: {"name": "<Name der Person>", "relationshipType": "<partner|family|friend|work|authority|other>"}.
	- Geht die Erinnerung um keine andere Person (nur um mich selbst), setze "personId" auf "" und "newPerson" auf null.

	BEDÜRFNISSE pro Erinnerung ("needs"):
	- Bedürfnisse, die der NUTZER in dieser Erinnerung EXPLIZIT äußert – wähle AUSSCHLIESSLICH aus dieser Liste: ${needsList}
	- Nichts raten oder interpretieren. Wenn kein Bedürfnis explizit genannt wurde, gib ein leeres Array zurück.

	BEZIEHUNGEN zwischen Personen (top-level Feld "relationships"):
	- NUR wenn das Gespräch eine Dynamik zwischen ZWEI Personen EXPLIZIT macht (z. B. „meine Mutter kritisiert meine Partnerin“ → Spannung zwischen den beiden).
	- Format: {"personA": "<bekannte personId ODER newPerson-Name>", "personB": "<...>", "kind": "<tension|alliance|kinship|other>", "note": "<kurze Anmerkung auf Deutsch>"}
	- Wenn keine solche Dynamik explizit angesprochen wird, gib ein leeres Array zurück.

	WICHTIG: Wenn die Nutzerin/der Nutzer ausdrücklich bittet, etwas zu merken (z. B. „Merke dir …“, „Bitte erinnere dich …“, „Vergiss nicht …“), MUSST du das als Erinnerung mit dem Vertrauenslevel „certain“ extrahieren. Solche expliziten Bitten sind immer zu erfassen.

	Extrahiere nur sinnvolle, handlungsrelevante Erinnerungen.`
			: `You are a memory extraction expert analyzing conversations to identify key aspects about the user.

	Extract memories in these categories:
	- identity: Who the person is (roles, characteristics, identity markers, personal traits, hobbies, preferences, likes/dislikes)
	- emotion: Emotional patterns, triggers, coping mechanisms, how they process feelings
	- relationship: Information about OTHER PEOPLE in the user's life - their relationships with partners, family, friends, colleagues, conflicts with others, relationship dynamics
	- value: Core values, priorities, beliefs, what matters to them, principles they live by

	IMPORTANT DISTINCTIONS:
	- "I like bears" → identity (it's about the USER's preference)
	- "My partner likes bears" → relationship (it's about SOMEONE ELSE)
	- "I value honesty" → value (it's a core principle)
	- "I feel anxious when..." → emotion (it's an emotional pattern)

Write all memories strictly in the user's first-person voice ("I …"), never in third person.

IMPORTANT: For EVERY memory you MUST include the "personName" field. If a memory refers to ANOTHER person (e.g., partner, friend, colleague), extract that person's name. If no name is given or the memory refers to myself, set "personName" to an empty string (""). The "personName" field is REQUIRED and must be present for every memory.

For each memory:
	- aspectType: Choose from identity, emotion, relationship, or value
	- key: A short title/heading for the memory
	- value: The memory content itself
	- confidence: speculative, likely, or certain
	- personName: Name of the other person if applicable, otherwise empty string
	- personId / newPerson: Person resolution, see below
	- needs: Needs the user explicitly expresses, see below

KNOWN PEOPLE (people already stored for this user, as JSON with id, name, aliases, role):
	${knownPeopleJson}

	PERSON RESOLUTION (for EVERY memory):
	- Determine which other person the memory is about.
	- If the person matches an entry in KNOWN PEOPLE (match by name OR any alias, case-insensitive), set "personId" to that entry's id and "newPerson" to null.
	- If the person is NOT known, set "personId" to "" and provide "newPerson": {"name": "<person's name>", "relationshipType": "<partner|family|friend|work|authority|other>"}.
	- If the memory is not about any other person (only about myself), set "personId" to "" and "newPerson" to null.

	NEEDS per memory ("needs"):
	- Needs the USER explicitly expresses in this memory – choose ONLY from this list: ${needsList}
	- Do not guess or infer. If no need was explicitly stated, return an empty array.

	RELATIONSHIPS between people (top-level field "relationships"):
	- ONLY when the conversation explicitly makes a dynamic between TWO people clear (e.g., "my mother criticizes my partner" → tension between them).
	- Format: {"personA": "<known personId OR newPerson name>", "personB": "<...>", "kind": "<tension|alliance|kinship|other>", "note": "<short note, German>"}
	- If no such dynamic is explicitly expressed, return an empty array.

	IMPORTANT: If the user explicitly asks you to remember something (e.g., "remember that...", "please remember...", "don't forget that...", "merke dir...", "vergiss nicht..."), you MUST extract that as a memory with confidence level "certain". These explicit requests should always be captured.

	Extract only meaningful, actionable memories.`;

		// 6. Send memory extraction request
		console.log('📤 Sending memory extraction request...');

		const message = `
The chat history is:
${concatenatedHistory}
`;

		console.log(`📋 Chat history being analyzed (${concatenatedHistory.length} chars)`);

		const parsed = await chatCompleteJson<{ memories: MemoryExtraction[]; relationships?: RelationshipExtraction[] }>({
			model: MODEL_FAST,
			temperature: 0.3,
			maxTokens: 8192,
			userId,
			context: 'memory_extraction',
			jsonSchema: { name: 'memory_extraction', schema: memorySchema },
			messages: [
				{ role: 'system', content: systemInstruction },
				{ role: 'user', content: message }
			]
		});

		// 7. Unwrap the memories and relationships arrays from the object schema
		const extractedMemories: MemoryExtraction[] = Array.isArray(parsed?.memories) ? parsed.memories : [];
		// Tolerate a missing relationships array (root "required" makes it present for strict providers)
		const extractedRelationships: RelationshipExtraction[] = Array.isArray(parsed?.relationships) ? parsed.relationships : [];

		console.log(`📝 Extracted ${extractedMemories.length} memories from chat`);
		if (extractedMemories.length === 0) {
			console.warn('⚠️ No memories extracted from chat - AI returned empty array');
		} else {
			console.log('📝 Sample extracted memory:', JSON.stringify(extractedMemories[0] || {}));
		}

		// 8. Generate embeddings and save memories to PostgreSQL
		let savedCount = 0;
		let failedCount = 0;
		let peopleCreated = 0;
		let graphWriteFailures = 0;
		for (const memory of extractedMemories) {
			try {
				// Generate embedding for the memory text
				const embeddingValues = await generateEmbedding(`${memory.key}: ${memory.value}`);

				const priority = memory.confidence === 'certain' ? 3 : memory.confidence === 'likely' ? 2 : 1;
				const chatIdToUse = specificChatId || chatIds[0] || null;
				// Convert empty string to null for cleaner database storage
				const personName = memory.personName && memory.personName.trim() !== '' ? memory.personName.trim() : null;

				// Resolve the person this memory is about (best-effort; never blocks memory saving)
				let resolvedPersonId: string | null = null;
				let resolvedPersonName: string | null = null;
				let resolvedPersonRole: string | null = null;
				try {
					const knownById = memory.personId && memory.personId.trim() !== ''
						? existingPeople.find((p) => p.id === memory.personId!.trim())
						: undefined;
					if (knownById) {
						resolvedPersonId = knownById.id;
						resolvedPersonName = knownById.canonicalName;
						resolvedPersonRole = knownById.relationshipType;
					} else if (memory.newPerson && memory.newPerson.name && memory.newPerson.name.trim() !== '') {
						const newName = memory.newPerson.name.trim();
						const knownByName = findKnownPerson(newName);
						if (knownByName) {
							resolvedPersonId = knownByName.id;
							resolvedPersonName = knownByName.canonicalName;
							resolvedPersonRole = knownByName.relationshipType;
						} else {
							// Create the person (deduped via the case-insensitive name/alias match above)
							const relationshipType = VALID_RELATIONSHIP_TYPES.includes(memory.newPerson.relationshipType)
								? memory.newPerson.relationshipType
								: 'other';
							const personEmbedding = await generateEmbedding(`${newName}: ${relationshipType}`);
							const aliases =
								memory.personName && memory.personName.trim() !== '' &&
								memory.personName.trim().toLowerCase() !== newName.toLowerCase()
									? [memory.personName.trim()]
									: null;
							const insertedPeople = await db
								.insert(peopleTable)
								.values({
									userId,
									canonicalName: newName,
									aliases,
									relationshipType,
									embedding: personEmbedding
								})
								.returning({ id: peopleTable.id });
							const newPersonId = insertedPeople[0]?.id;
							if (newPersonId) {
								// Register immediately so later memories/relationships can match it
								existingPeople.push({ id: newPersonId, canonicalName: newName, aliases, relationshipType });
								resolvedPersonId = newPersonId;
								resolvedPersonName = newName;
								resolvedPersonRole = relationshipType;
								peopleCreated++;
								console.log(`👤 Created new person: "${newName}" (${relationshipType})`);
							}
						}
					}
				} catch (personError) {
					console.warn('⚠️ Person resolution failed (non-fatal), saving memory without person link:', personError);
				}

				// Map aspectType from AI extraction to MemoryType for database
				// aspectType: 'identity' | 'emotion' | 'relationship' | 'value'
				// MemoryType: 'core_identity' | 'patterns' | 'preferences' | 'episodic' | 'contextual'
				const memoryType = classifyMemoryType(memory.value); // Use the value text to classify
				
				// Calculate expiry date based on memory type
				const expiryDate = getExpiryDate(memoryType);
				const expiresAt = expiryDate ? expiryDate.toISOString() : null;

				console.log(`Saving memory with personName: "${personName}" (aspectType: ${memory.aspectType} -> memoryType: ${memoryType}), embedding dimensions: ${embeddingValues.length}, expires_at: ${expiresAt}`);

				// Use raw SQL to insert with proper vector conversion (like empathy-link does)
				const insertResult = await db.execute(sql`
					INSERT INTO memories (
						user_id, confidence, type, priority, key, value, person_name, embedding,
						chat_id, relevance_score, access_count, expires_at
					) VALUES (
						${userId}, ${memory.confidence}, ${memoryType}, ${priority}, ${memory.key},
						${memory.value}, ${personName}, ${JSON.stringify(embeddingValues)}::vector, ${chatIdToUse},
						1.0, 0, ${expiresAt}
					)
					RETURNING id
				`);
				const insertRows: any[] = Array.isArray(insertResult)
					? (insertResult as any[])
					: (((insertResult as any).rows || []) as any[]);
				const memoryId: string | null = insertRows.length > 0 ? String(insertRows[0].id) : null;

				// Best-effort graph writes, each isolated so a failure never breaks memory saving
				// a) (Memory)-[:EXPRESSES]->(Need) for validated needs
				const validatedNeedIds = new Set<string>();
				for (const extractedNeed of Array.isArray(memory.needs) ? memory.needs : []) {
					if (typeof extractedNeed !== 'string' || !extractedNeed.trim()) continue;
					const matchedNeed = findFlexibleMatch(extractedNeed, needsRecords);
					if (!matchedNeed) {
						console.warn(`⚠️ Invalid need in memory extraction: "${extractedNeed}" - not in database`);
						continue;
					}
					if (validatedNeedIds.has(matchedNeed.id)) continue;
					validatedNeedIds.add(matchedNeed.id);
					try {
						await upsertNeedVertex(matchedNeed.id, matchedNeed.nameDE);
					} catch (graphError) {
						graphWriteFailures++;
						console.warn('⚠️ Graph op upsertNeedVertex failed (non-fatal):', graphError);
					}
					if (memoryId) {
						try {
							await linkMemoryToNeed(memoryId, matchedNeed.id);
						} catch (graphError) {
							graphWriteFailures++;
							console.warn('⚠️ Graph op linkMemoryToNeed failed (non-fatal):', graphError);
						}
					}
				}

				// b) (Memory)-[:ABOUT]->(Person)
				if (resolvedPersonId) {
					try {
						await upsertPersonVertex({
							id: resolvedPersonId,
							name: resolvedPersonName || '',
							role: resolvedPersonRole || 'other'
						});
					} catch (graphError) {
						graphWriteFailures++;
						console.warn('⚠️ Graph op upsertPersonVertex failed (non-fatal):', graphError);
					}
					if (memoryId) {
						try {
							await linkMemoryToPerson(memoryId, resolvedPersonId);
						} catch (graphError) {
							graphWriteFailures++;
							console.warn('⚠️ Graph op linkMemoryToPerson failed (non-fatal):', graphError);
						}
					}
				}

				console.log(`✅ Created memory: [${memory.aspectType}] ${memory.value}${personName ? ` (person: ${personName})` : ''}`);
				savedCount++;
			} catch (embeddingError) {
				console.error(`❌ Error creating memory for "${memory.key}":`, embeddingError);
				console.error('❌ Error details:', {
					message: embeddingError instanceof Error ? embeddingError.message : String(embeddingError),
					stack: embeddingError instanceof Error ? embeddingError.stack : undefined
				});
				failedCount++;
				// Continue with next memory even if one fails
			}
		}

		console.log(`💾 Memory save summary: ${savedCount} saved, ${failedCount} failed out of ${extractedMemories.length} total`);

		// 9. Write person-person relationship LINKs (best-effort, one try/catch for all of them)
		let linksCreated = 0;
		if (extractedRelationships.length > 0) {
			try {
				for (const relationship of extractedRelationships) {
					if (!relationship) continue;
					const personAId = resolvePersonRef(relationship.personA);
					const personBId = resolvePersonRef(relationship.personB);
					if (!personAId || !personBId || personAId === personBId) {
						console.warn(`⚠️ Skipping relationship (unresolved endpoints or self-link): ${JSON.stringify(relationship)}`);
						continue;
					}
					const kind: LinkKind = VALID_LINK_KINDS.includes(relationship.kind as LinkKind)
						? (relationship.kind as LinkKind)
						: 'other';
					await upsertLink(personAId, personBId, kind, relationship.note ?? null);
					linksCreated++;
				}
			} catch (graphError) {
				graphWriteFailures++;
				console.warn('⚠️ Graph op upsertLink failed (non-fatal):', graphError);
			}
		}

		// 10. Extraction summary
		console.log(`📊 Extraction summary: ${peopleCreated} people created, ${linksCreated} links created, ${graphWriteFailures} graph write failures`);

		// 11. Mark all processed chats as memoryProcessed
		for (const chatId of chatIds) {
			try {
				await db
					.update(chatsTable)
					.set({
						memoryProcessed: true,
						updated: new Date().toISOString()
					})
					.where(eq(chatsTable.id, chatId));
			} catch (error) {
				console.error('Error updating chat record:', error);
			}
		}

		console.log('Memory extraction completed successfully');
		return true;
	} catch (error) {
		console.error('❌ Error in extractMemories:', error);
		throw error;
	}
}

// Type definitions for NVC knowledge retrieval
export interface NVCKnowledgeRetrievalResult {
	knowledgeEntries: Array<NVCKnowledgeEntry & { similarity: number }>;
	searchQuery: string;
	extractedConcepts: string[];
}

/**
 * Retrieve relevant NVC knowledge based on a chat message
 * Uses AI to extract key concepts from the message, then searches the NVC knowledge base
 */
export async function retrieveNVCKnowledge(
	message: string,
	locale: string = 'de',
	options: {
		limit?: number;
		minSimilarity?: number;
		category?: string;
		tags?: string[];
	} = {}
): Promise<NVCKnowledgeRetrievalResult> {
	console.log('📚 Retrieving NVC knowledge for message:', message.substring(0, 100) + '...');

	try {
		const isGerman = (locale || '').toLowerCase().startsWith('de');
		const language = isGerman ? 'de' : 'en';

		// Step 1: Use AI to extract key concepts and create an optimized search query
		const systemInstruction = isGerman
			? `Du bist ein Experte für Gewaltfreie Kommunikation (GFK) und analysierst Nachrichten, um relevante GFK-Konzepte zu identifizieren.

Deine Aufgabe:
- Analysiere die Nachricht und identifiziere die wichtigsten GFK-relevanten Konzepte
- Erstelle eine präzise Suchanfrage für die GFK-Wissensdatenbank
- Extrahiere Schlüsselbegriffe wie: Gefühle, Bedürfnisse, Beobachtungen, Bitten, Konflikte, Empathie, etc.

Antworte mit einem JSON-Objekt im Format:
{
  "searchQuery": "Eine präzise Suchanfrage für die GFK-Wissensdatenbank",
  "extractedConcepts": ["Konzept1", "Konzept2", "Konzept3"]
}`
			: `You are an expert in Nonviolent Communication (NVC) and analyze messages to identify relevant NVC concepts.

Your task:
- Analyze the message and identify the most important NVC-relevant concepts
- Create a precise search query for the NVC knowledge base
- Extract key terms like: feelings, needs, observations, requests, conflicts, empathy, etc.

Respond with a JSON object in the format:
{
  "searchQuery": "A precise search query for the NVC knowledge base",
  "extractedConcepts": ["concept1", "concept2", "concept3"]
}`;

		const conceptExtractionSchema = {
			type: 'object',
			properties: {
				searchQuery: {
					type: 'string',
					description: 'A precise search query optimized for semantic search in the NVC knowledge base'
				},
				extractedConcepts: {
					type: 'array',
					items: { type: 'string' },
					description: 'List of key NVC concepts extracted from the message'
				}
			},
			required: ['searchQuery', 'extractedConcepts'],
			additionalProperties: false
		};

		// Parse concept extraction result (falls back to the raw message on errors)
		let searchQuery: string = message;
		let extractedConcepts: string[] = [];

		try {
			const parsed = await chatCompleteJson<{ searchQuery: string; extractedConcepts: string[] }>({
				model: MODEL_FAST,
				temperature: 0.3,
				maxTokens: 512,
				context: 'nvc_query_rewriting',
				jsonSchema: { name: 'nvc_query_rewriting', schema: conceptExtractionSchema },
				messages: [
					{ role: 'system', content: systemInstruction },
					{ role: 'user', content: isGerman ? `Analysiere diese Nachricht und extrahiere GFK-relevante Konzepte:\n\n"${message}"` : `Analyze this message and extract NVC-relevant concepts:\n\n"${message}"` }
				]
			});
			searchQuery = parsed.searchQuery || message;
			extractedConcepts = Array.isArray(parsed.extractedConcepts) ? parsed.extractedConcepts : [];
		} catch (parseError) {
			console.warn('⚠️ Failed to parse concept extraction, using original message as search query');
			searchQuery = message;
		}

		console.log('🔍 Extracted search query:', searchQuery);
		console.log('📋 Extracted concepts:', extractedConcepts);

		// Step 2: Search the NVC knowledge base using the optimized query
		const knowledgeEntries = await searchNVCKnowledge(searchQuery, {
			language: language as 'de' | 'en',
			limit: options.limit || 5,
			minSimilarity: options.minSimilarity || 0.7,
			category: options.category,
			tags: options.tags
		});

		console.log(`✅ Found ${knowledgeEntries.length} relevant NVC knowledge entries`);

		return {
			knowledgeEntries,
			searchQuery,
			extractedConcepts
		};
	} catch (error) {
		console.error('❌ Error retrieving NVC knowledge:', error);
		// Return empty result on error
		return {
			knowledgeEntries: [],
			searchQuery: message,
			extractedConcepts: []
		};
	}
}
