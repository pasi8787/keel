import { isPseudoClientId, isUnattendedClientId } from "../core/runtime/client-id-utils.js";
import type { ElsewhereRunning } from "../../shared/protocol.js";
import type { UniversalConversation } from "./universal-types.js";
import { UniversalSession } from "./universal-session.js";

export function listSeatElsewhere(
	sessions: ReadonlyMap<string, UniversalSession>,
	excludeClientId: string,
): ElsewhereRunning[] {
	const self = sessions.get(excludeClientId);
	const selfActiveId = self?.activeConversationId();

	const byId = new Map<string, ElsewhereRunning>();
	for (const [clientId, session] of sessions) {
		if (clientId === excludeClientId) continue;
		if (clientId === "") continue;
		const exposeSubagents = isUnattendedClientId(clientId) || isPseudoClientId(clientId);
		const activeId = session.activeConversationId();
		for (const conv of session.heldConversations()) {
			if (conv.isEphemeral) continue;
			const streaming = session.heldConversationStreaming(conv.id);
			const hasQuestion = session.heldConversationHasQuestion(conv.id);
			if (conv.id !== activeId && !streaming && !hasQuestion) continue;
			const isSubagent = Boolean(conv.isSubagent);

			if (isSubagent && !exposeSubagents && !streaming && conv.id !== activeId) continue;
			if (isSubagent && !conv.subagentParentId) continue;
			if (!streaming && !hasQuestion && UniversalSession.isDefaultTitle(conv.title) && conv.messages.length === 0) {
				continue;
			}
			if (conv.id === selfActiveId) continue;
			const questionTitle = session.heldQuestionTitle(conv.id);
			const existing = byId.get(conv.id);
			if (existing) {
				const preferNew = (!existing.isStreaming && streaming) || (!existing.hasQuestion && hasQuestion);
				if (preferNew)
					byId.set(conv.id, { ...existing, ...rowFor(session, clientId, conv, streaming, hasQuestion, questionTitle) });
				continue;
			}
			byId.set(conv.id, rowFor(session, clientId, conv, streaming, hasQuestion, questionTitle));
		}
	}
	return [...byId.values()];
}

function rowFor(
	session: UniversalSession,
	clientId: string,
	conv: UniversalConversation,
	streaming: boolean,
	hasQuestion: boolean,
	questionTitle: string | undefined,
): ElsewhereRunning {
	const isSubagent = Boolean(conv.isSubagent);
	return {
		engine: session.engineId,
		title: conv.title,
		cwd: conv.cwd ?? session.cwd,
		isStreaming: streaming,
		owner: clientId,
		convId: conv.id,
		independent: true,
		...(isSubagent ? { isSubagent: true, parentId: conv.subagentParentId } : {}),
		...(isPseudoClientId(clientId) ? { pseudo: true as const } : {}),
		...(hasQuestion ? { hasQuestion: true as const } : {}),
		...(questionTitle ? { questionTitle } : {}),
	};
}

export function isSeatHeldByOther(
	sessions: ReadonlyMap<string, UniversalSession>,
	clientId: string,
	convId: string,
): boolean {
	for (const [id, session] of sessions) {
		if (id === clientId) continue;
		if (session.activeConversationId() === convId) return true;
		if (session.heldConversationStreaming(convId) || session.heldConversationHasQuestion(convId)) return true;
	}
	return false;
}
