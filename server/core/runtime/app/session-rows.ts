import type { TransportPort } from "../contracts/ports.js";
import type { ElsewhereRunning } from "../../../../shared/protocol.js";
import { type SessionKey, sessionKeyOf } from "../../../../shared/session.js";
import { ResidencyRegistry } from "../../../residency.js";
import { emitSessionFrame } from "../../../session-frame.js";
import { SessionIndex, type SessionRecord, type SessionSource } from "../../../session-index.js";
import type { ConversationFrameFact } from "../domains/history/frame.js";
import type { HistoryEntry } from "../domains/history/list.js";
import { sessionIdFromFileName } from "../session-id-shape.js";

export function piSessionIdFromFile(file: string | undefined): string | undefined {
	if (!file) return undefined;
	const name = file.replace(/\\/g, "/").split("/").pop() ?? "";
	return sessionIdFromFileName(name);
}

export function piSessionIdOfFact(fact: Pick<ConversationFrameFact, "id" | "sessionId" | "sessionFile">): string {
	if (fact.sessionId) return fact.sessionId;
	return piSessionIdFromFile(fact.sessionFile) ?? fact.id;
}

export interface PiShadowSessionRowsInput {
	transport: TransportPort;

	cwd: string;

	entries: readonly HistoryEntry[];

	facts: readonly ConversationFrameFact[];
	isPinned?: (cwd: string, sessionFile: string) => boolean;

	hasMore?: boolean;

	elsewhere?: readonly ElsewhereRunning[];

	requestId?: string;
}

function entryParent(entry: HistoryEntry): string | undefined {
	return entry.subagentParentSessionId ?? piSessionIdFromFile(entry.subagentParentSessionFile);
}

export function emitPiShadowSessionRows(input: PiShadowSessionRowsInput): void {
	if (input.transport.isClosed()) return;
	const engine = "pi" as const;
	const keyOf = (id: string): SessionKey => sessionKeyOf(engine, id);
	const project = input.cwd;
	const normId = (id: string): string => id.trim().toLowerCase();

	const factBySessionId = new Map<string, ConversationFrameFact>();
	for (const fact of input.facts) factBySessionId.set(normId(piSessionIdOfFact(fact)), fact);

	const sessionIdByConvId = new Map<string, string>();
	for (const fact of input.facts) sessionIdByConvId.set(fact.id, piSessionIdOfFact(fact));
	const factParentOf = (fact: ConversationFrameFact | undefined): SessionKey | undefined =>
		fact?.parentId ? keyOf(sessionIdByConvId.get(fact.parentId) ?? fact.parentId) : undefined;

	const factBadgesOf = (fact: ConversationFrameFact | undefined) => ({
		...(fact?.botId ? { botId: fact.botId } : {}),
		...(fact?.botName ? { botName: fact.botName } : {}),
		...(fact?.nativeCli ? { nativeCliLive: fact.nativeCli } : {}),
	});

	const records: SessionRecord[] = input.entries.map((entry) => {
		const fact = factBySessionId.get(normId(entry.id));

		const entryParentId = entryParent(entry);
		const parent = factParentOf(fact) ?? (entryParentId ? keyOf(entryParentId) : undefined);
		const factBadges = factBadgesOf(fact);
		const badges = {
			...(entry.channel ? { channel: entry.channel } : {}),
			...(entry.nativeCli ? { nativeCli: entry.nativeCli } : {}),
			...factBadges,
		};

		const factTitle = fact?.title?.trim();
		const edited = Math.max(entry.editedAt ?? 0, fact?.updatedAt ?? 0);
		const messageCount = fact && (fact.sessionId || fact.messageCount > 0) ? fact.messageCount : entry.messageCount;
		return {
			key: keyOf(entry.id),
			project: entry.cwd || project,
			title: factTitle || entry.title,
			messageCount,
			modified: Math.max(entry.updatedAt, fact?.updatedAt ?? 0),
			...(edited > 0 ? { editedAt: edited } : {}),
			...(input.isPinned?.(entry.cwd, entry.sessionFile) ? { pinned: true } : {}),
			...(parent ? { parent, depth: entryParentId ? (entry.subagentDepth ?? 1) : 1 } : {}),
			...(Object.keys(badges).length > 0 ? { badges } : {}),
			address: entry.sessionFile,
			persisted: true,
		};
	});

	const source: SessionSource = { engine, list: () => records };
	const index = new SessionIndex({ sources: [source] });
	const residency = new ResidencyRegistry();

	const diskIds = new Set(input.entries.map((entry) => normId(entry.id)));

	for (const fact of input.facts) {
		const id = piSessionIdOfFact(fact);
		const key = keyOf(id);
		residency.open(key);
		if (!diskIds.has(normId(id))) {
			const parent = factParentOf(fact);
			const badges = factBadgesOf(fact);
			index.upsertDraft({
				key,
				project: fact.cwd || project,
				title: fact.title,
				messageCount: fact.messageCount,
				modified: fact.updatedAt ?? 0,
				...(fact.updatedAt ? { editedAt: fact.updatedAt } : {}),
				...(parent ? { parent, depth: 1 } : {}),
				...(fact.sessionFile ? { address: fact.sessionFile } : {}),
				...(Object.keys(badges).length > 0 ? { badges } : {}),
				persisted: false,
				...(fact.isEphemeral ? { ephemeral: true } : {}),
			});
		}
	}

	const factById = new Map<string, ConversationFrameFact>();
	for (const fact of input.facts) factById.set(normId(piSessionIdOfFact(fact)), fact);

	emitSessionFrame(
		{
			send: (message) => {
				if (!input.transport.isClosed()) input.transport.send(message);
			},
		},
		{
			project,
			engine,
			index,
			residency,
			...(input.hasMore ? { hasMore: true } : {}),
			...(input.elsewhere !== undefined ? { elsewhere: [...input.elsewhere] } : {}),
			...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
			activity: (key) => {
				const fact = factById.get(normId(key.id));
				if (!fact) return {};
				return {
					...(fact.isStreaming ? { streaming: true } : {}),
					...(fact.completionPending ? { pending: true } : {}),

					...(fact.hasQuestion ? { question: "" } : {}),
				};
			},
		},
	);
}
