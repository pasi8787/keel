import type { EngineId } from "../../shared/protocol.js";
import { normalizePathKey } from "../client-state.js";
import { type SessionKey, isDefaultConversationTitle, sessionKeyOf } from "../../shared/session.js";
import { lastUserMessageAt } from "../core/runtime/domains/history/edited-at.js";
import { ResidencyRegistry } from "../residency.js";
import { emitSessionFrame } from "../session-frame.js";
import { SessionIndex, type SessionRecord, type SessionSource } from "../session-index.js";
import { setUniversalSessionListLimit, type SessionListHost } from "./session-list.js";
import { subagentParentEngineOf, subagentParentIsUniversal, type UniversalConversation } from "./universal-types.js";

function firstUserText(conv: UniversalConversation): string {
	for (const message of conv.messages) {
		if (message.role !== "user") continue;
		for (const block of message.content) {
			if (block.type === "text" && typeof (block as { text?: unknown }).text === "string") {
				return (block as { text: string }).text;
			}
		}
	}
	return "";
}

export function isPendingUniversalTurn(turn?: {
	steeringQueue?: readonly unknown[];
	followUpQueue?: readonly unknown[];
}): boolean {
	return Boolean(turn && ((turn.steeringQueue?.length ?? 0) > 0 || (turn.followUpQueue?.length ?? 0) > 0));
}

export function hasUniversalHistoryRow(conv: UniversalConversation): boolean {
	if (conv.isSubagent && conv.isEphemeral) return false;
	const messageCount = conv.messageCount ?? conv.messages.length;
	return messageCount > 0 || Boolean(conv.pinned) || !isDefaultConversationTitle(conv.title);
}

export function universalConversationRecord(
	engine: EngineId,
	project: string,
	conv: UniversalConversation,
	persisted: boolean,
	projectOverride?: string,
	parentEngine?: EngineId,
): SessionRecord {
	const keyOf = (id: string): SessionKey => sessionKeyOf(engine, id);
	const editedAt = conv.editedAt ?? lastUserMessageAt(conv.messages);
	const parentId = conv.subagentParentId;
	const resolvedParentEngine = parentEngine ?? (subagentParentEngineOf(conv, engine) as EngineId);
	return {
		key: keyOf(conv.id),
		project: projectOverride ?? conv.cwd ?? project,
		title: conv.title,
		firstMessage: conv.firstMessage || firstUserText(conv) || conv.title,
		messageCount: conv.messageCount ?? conv.messages.length,
		modified: conv.updatedAt,
		...(editedAt ? { editedAt } : {}),
		pinned: Boolean(conv.pinned),
		...(parentId ? { parent: sessionKeyOf(resolvedParentEngine, parentId), depth: 1 } : {}),
		...(conv.subagentType || conv.subagentError || conv.subagentReadOnly
			? {
					badges: {
						...(conv.subagentType ? { agentPreset: conv.subagentType } : {}),
						...(conv.subagentError ? { error: conv.subagentError } : {}),
						...(conv.subagentReadOnly ? { readOnly: true } : {}),
					},
				}
			: {}),
		persisted,

		...(!persisted && conv.isEphemeral ? { ephemeral: true } : {}),
	};
}

export function crossProjectSubagentConversations(
	project: string,
	load: (cwd: string) => UniversalConversation[],
	listAcrossProjects?: () => UniversalConversation[],
): UniversalConversation[] {
	const out: UniversalConversation[] = [];
	try {
		const have = new Set(load(project).map((conv) => conv.id));
		for (const extra of listAcrossProjects?.() ?? []) {
			if (have.has(extra.id)) continue;
			if (!extra.isSubagent || !extra.subagentParentId) continue;
			if (subagentParentIsUniversal(extra)) continue;
			out.push(extra);
			have.add(extra.id);
		}
	} catch {}
	return out;
}

export function emitUniversalShadowSessionRows(
	host: SessionListHost,
	engine: EngineId,
	options: { project?: string; hasMore?: boolean } = {},
): void {
	const project = options.project ?? host.cwd();
	const projectKey = normalizePathKey(project);
	const keyOf = (id: string): SessionKey => sessionKeyOf(engine, id);
	const toRecord = (
		conv: UniversalConversation,
		persisted: boolean,
		projectOverride?: string,
		parentEngine?: EngineId,
	): SessionRecord => universalConversationRecord(engine, project, conv, persisted, projectOverride, parentEngine);

	let snapshot: UniversalConversation[] | undefined;
	const memoryConvs = host.conversations();
	const load = (targetCwd: string): UniversalConversation[] => {
		const raw =
			normalizePathKey(targetCwd) === projectKey
				? (snapshot ??= host.listConversations(targetCwd))
				: host.listConversations(targetCwd);

		return raw.map((conv) => memoryConvs.get(conv.id) ?? conv).filter(hasUniversalHistoryRow);
	};

	const crossProjectExtras = crossProjectSubagentConversations(
		project,
		load,
		() => host.listSubagentConversationsAcrossProjects?.() ?? [],
	);

	const source: SessionSource = {
		engine,
		list: (targetCwd) =>
			normalizePathKey(targetCwd) === projectKey
				? [
						...load(targetCwd).map((conv) => toRecord(conv, true)),

						...crossProjectExtras.map((conv) => toRecord(conv, true, undefined, "pi")),
					]
				: load(targetCwd).map((conv) => toRecord(conv, true)),
	};
	const index = new SessionIndex({ sources: [source] });
	const residency = new ResidencyRegistry();

	const disk = load(project);
	const diskIds = new Set(disk.map((conv) => conv.id));
	for (const conv of host.conversations().values()) {
		if (normalizePathKey(conv.cwd ?? host.cwd()) !== projectKey) continue;
		residency.open(keyOf(conv.id));

		if (!diskIds.has(conv.id)) index.upsertDraft(toRecord(conv, false));
	}

	const questionByConversation = new Map(host.questions().map((question) => [question.conversationId, question]));
	const defaultTitle = host.lang() === "zh" ? "新对话" : "New chat";

	emitSessionFrame(host, {
		project,
		engine,
		index,
		residency,

		limit: setUniversalSessionListLimit(host, project),
		...(options.hasMore ? { hasMore: true } : {}),
		elsewhere: host.elsewhere?.() ?? [],
		activity: (key) => {
			const conv = host.conversations().get(key.id);
			const question = questionByConversation.get(key.id);
			return {
				...(conv && host.isStreaming(conv) ? { streaming: true } : {}),
				...(conv && host.isPending?.(conv) ? { pending: true } : {}),
				...(question
					? { question: question.questions[0]?.question ?? "", questionId: question.id }
					: conv?.subagentRequiresAction
						? { question: "" }
						: {}),
			};
		},
		displayName: (record) => record.title.trim() || defaultTitle,
	});
}
