import { randomUUID } from "node:crypto";
import type { ServerMessage } from "../../shared/protocol.js";
import type { PluginRunEvent } from "../core/runtime/contracts/plugin.js";
import type { AgentEventSink } from "./driver-base.js";
import type { UniversalSessionStore } from "./session-store.js";
import { makeTurnErrorMessage, stashQueueAfterInterrupt, type ActiveUniversalTurn } from "./turn-plan.js";
import { hasUniversalHistoryRow } from "./session-rows.js";
import type { UniversalConversation } from "./universal-types.js";

export interface TurnAbortHost {
	readonly activeTurns: Map<string, ActiveUniversalTurn>;
	readonly conversationAborts: Map<string, Promise<void>>;
	readonly deltaSeqByConversation: Map<string, number>;
	readonly store: UniversalSessionStore;
	getCwd(): string;
	getCurrentModel(): string;
	flushAssistantStretch(turn: ActiveUniversalTurn): void;
	denyPendingApprovals(reason: string, conversationId?: string): void;
	cancelQuestions(conversationId: string, reason: string): void;
	finalizeTurn(turn: ActiveUniversalTurn): void;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	emitConversations(): void;
	flushSnapshot(): void;
	refreshSessions(): Promise<void>;
	send(msg: ServerMessage): void;
	clientId?: string;
	onRunEvent?: (event: PluginRunEvent) => void;
}

export function guardUniversalSink(
	sink: AgentEventSink,
	isCurrent: () => boolean,
	isReachable: () => boolean,
): AgentEventSink {
	const reachableKeys = new Set<keyof AgentEventSink>([
		"onSubagentSpawned",
		"onSubagentMessage",
		"onSubagentReset",
		"onSubagentClosed",
		"onApprovalRequest",
		"onAskUserQuestions",
	]);
	return new Proxy(sink, {
		get: (target, key: keyof AgentEventSink) => {
			const value = target[key];
			if (typeof value !== "function") return value;
			const allowed = reachableKeys.has(key) ? isReachable : isCurrent;
			return (...args: unknown[]) => {
				if (!allowed()) return undefined;
				return (value as (...args: unknown[]) => unknown).apply(target, args);
			};
		},
	});
}

export function attachUniversalTurnError(host: TurnAbortHost, turn: ActiveUniversalTurn, errText: string): void {
	if (host.activeTurns.get(turn.conv.id) !== turn) return;
	host.flushAssistantStretch(turn);
	const now = Date.now();
	turn.conv.messages.push(
		makeTurnErrorMessage({
			id: `a-${now}-${randomUUID()}`,
			errText,
			now,
			model: host.getCurrentModel(),
			...(turn.modelRetries ? { retries: turn.modelRetries } : {}),
		}),
	);
}

export function emitUniversalDelta(
	host: TurnAbortHost,
	turn: ActiveUniversalTurn,
	assistantMessageEvent: { type: string; contentIndex?: number; delta?: string },
): void {
	if (!turn.streamingMessage) return;
	const seq = (host.deltaSeqByConversation.get(turn.conv.id) ?? 0) + 1;
	host.deltaSeqByConversation.set(turn.conv.id, seq);
	host.send({
		type: "message_delta",
		conversationId: turn.conv.id,
		seq,
		messageId: turn.streamingMessage.id,
		usage: null,
		assistantMessageEvent,
	});
	if (assistantMessageEvent.type === "text_delta" && assistantMessageEvent.delta) {
		host.onRunEvent?.({
			type: "message_delta",
			conversationId: turn.conv.id,
			...(host.clientId ? { clientId: host.clientId } : {}),
			...(turn.conv.driverSessionId ? { sessionId: turn.conv.driverSessionId } : {}),
			runId: turn.runId,
			delta: assistantMessageEvent.delta,
			at: Date.now(),
		});
	}
}

export interface AbortUniversalOptions {
	preserveQueue?: boolean;
	silent?: boolean;
}

export async function abortUniversalConversation(
	host: TurnAbortHost,
	conversationId: string,
	options?: AbortUniversalOptions,
): Promise<void> {
	const existing = host.conversationAborts.get(conversationId);
	if (existing) return existing;
	const turn = host.activeTurns.get(conversationId);
	if (!turn) {
		if (!options?.silent) host.emitNotice("info", "已停止生成", "Generation stopped");
		return;
	}
	host.denyPendingApprovals("aborted", conversationId);
	turn.abortController.abort();
	host.cancelQuestions(conversationId, "Generation stopped");
	const preserved = options?.preserveQueue ? [...turn.steeringQueue, ...turn.followUpQueue] : [];
	turn.steeringQueue.length = 0;
	turn.followUpQueue.length = 0;
	const aborting = Promise.resolve().then(async () => {
		host.finalizeTurn(turn);
		await turn.driver.abort();
		if (preserved.length > 0) stashQueueAfterInterrupt(turn.conv.id, preserved);
		if (!options?.silent) host.emitNotice("info", "已停止生成", "Generation stopped");
	});
	host.conversationAborts.set(conversationId, aborting);
	try {
		await aborting;
	} finally {
		if (host.conversationAborts.get(conversationId) === aborting) {
			host.conversationAborts.delete(conversationId);
		}
	}
}

export async function settleUniversalTranscript(
	host: TurnAbortHost,
	conv: UniversalConversation,
	resetDriver: boolean,
): Promise<void> {
	if (resetDriver) {
		conv.driverSessionId = undefined;
		conv.pendingContextRebuild = conv.messages.length > 0;
	}
	conv.updatedAt = Date.now();
	if (!conv.isEphemeral && hasUniversalHistoryRow(conv)) {
		await host.store.saveConversation(conv.cwd ?? host.getCwd(), conv);
	}
	host.emitConversations();
	host.flushSnapshot();
	void host.refreshSessions();
}
