import { isRunKind, type Conversation, type ConversationRegistry } from "../../kernel/conversation/index.js";
import type { ConversationId } from "../../contracts/ids.js";
import { normalizePathKey } from "../../projects-schema.js";

const SESSION_ID_IN_FILE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

function sessionIdFromFile(file: string | undefined): string | undefined {
	if (!file) return undefined;
	return SESSION_ID_IN_FILE.exec(file)?.[1]?.toLowerCase();
}

export function resolveConversationByRowId(
	registry: ConversationRegistry<Conversation>,
	rawId: string,
	sessionIdOf?: (conversationId: string) => string | undefined,
): Conversation | undefined {
	const raw = rawId.trim();
	if (!raw) return undefined;
	const direct = registry.get(raw as ConversationId);
	if (direct) return direct;
	const want = normalizePathKey(raw);
	const byFile =
		registry.bySessionFile(raw) ??
		registry.list().find((c) => c.meta.sessionFile && normalizePathKey(c.meta.sessionFile) === want);
	if (byFile) return byFile;
	const lower = raw.toLowerCase();
	return registry
		.list()
		.find((c) => sessionIdOf?.(c.id)?.toLowerCase() === lower || sessionIdFromFile(c.meta.sessionFile) === lower);
}

/**
 * 收集属于指定父对话的子代理后代（兼容 `"subagent"` 与 `"child"`，支持多层嵌套与 sessionId 形式的 parentId）。
 */
export function subagentDescendantsOf(
	registry: ConversationRegistry<Conversation>,
	rootId: ConversationId,
	sessionIdOf?: (conversationId: string) => string | undefined,
): Conversation[] {
	const all = registry.list();
	const byId = new Map<string, Conversation>();
	const bySessionId = new Map<string, Conversation>();
	for (const c of all) {
		byId.set(c.id, c);
		const sid = sessionIdOf?.(c.id)?.trim().toLowerCase() ?? sessionIdFromFile(c.meta.sessionFile);
		if (sid) bySessionId.set(sid, c);
	}
	const parentOf = (c: Conversation): Conversation | undefined => {
		const pid = c.meta.parentId?.trim();
		if (!pid) return undefined;
		return byId.get(pid) ?? bySessionId.get(pid.toLowerCase());
	};
	const isDescendant = (c: Conversation, ancestorId: string): boolean => {
		let cur = parentOf(c);
		const seen = new Set<string>();
		while (cur && !seen.has(cur.id)) {
			if (cur.id === ancestorId) return true;
			seen.add(cur.id);
			cur = parentOf(cur);
		}
		return false;
	};
	return all.filter((c) => isRunKind(c.meta.kind) && isDescendant(c, rootId));
}

export function hasRunningSubagentDescendant(
	descendants: readonly Conversation[],
	ancestorId: string,
	sessionIdOf?: (conversationId: string) => string | undefined,
): boolean {
	const byId = new Map<string, Conversation>();
	const bySessionId = new Map<string, Conversation>();
	for (const c of descendants) {
		byId.set(c.id, c);
		const sid = sessionIdOf?.(c.id)?.trim().toLowerCase() ?? sessionIdFromFile(c.meta.sessionFile);
		if (sid) bySessionId.set(sid, c);
	}
	const parentOf = (c: Conversation): Conversation | undefined => {
		const pid = c.meta.parentId?.trim();
		if (!pid) return undefined;
		return byId.get(pid) ?? bySessionId.get(pid.toLowerCase());
	};
	return descendants.some((other) => {
		if (other.phase !== "running" || !isRunKind(other.meta.kind)) return false;
		let cur = parentOf(other);
		const seen = new Set<string>();
		while (cur && !seen.has(cur.id)) {
			if (cur.id === ancestorId) return true;
			seen.add(cur.id);
			cur = parentOf(cur);
		}
		return false;
	});
}
