import type { AgentTurnMeta } from "./driver-base.js";
import type { TurnSubmitVerdict } from "../core/runtime/contracts/session.js";
import { normalizePathKey } from "../client-state.js";
import {
	acpSubagentCardId,
	noteAcpSubagentTurnEnd,
	settleAcpSubagentsAtTurnEnd,
	type AcpSubagentRuntimeHost,
} from "./acp-subagent-runtime.js";
import { finishTurnTiming } from "../turn-timing.js";
import { lastAssistantOutcome, lastAssistantText } from "../core/runtime/plugin-run-timing.js";
import { closeOrphanToolCalls, type ActiveUniversalTurn } from "./turn-plan.js";
import type { UniversalConversation, UniversalConversationStats } from "./universal-types.js";

export interface TurnFinalizeHost {
	activeTurn(conversationId: string): ActiveUniversalTurn | undefined;
	activeTurnCount(): number;
	deleteActiveTurn(conversationId: string): void;
	isDisposed(): boolean;
	snapshotTimer(): NodeJS.Timeout | null;
	setSnapshotTimer(timer: NodeJS.Timeout | null): void;
	cancelQuestions(conversationId: string, reason: string): void;
	onRunEvent(event: {
		type: "run_end";
		conversationId: string;
		clientId: string;
		sessionId?: string;
		runId: string;
		at: number;

		stopReason?: string;
		errorMessage?: string;
		isError?: boolean;

		text?: string;
	}): void;
	clientId(): string;
	acpHost(): AcpSubagentRuntimeHost;
	flushAssistantStretch(turn: ActiveUniversalTurn): void;
	ensureStats(conv: UniversalConversation): UniversalConversationStats;
	settleTurnCost(conv: UniversalConversation, driver: ActiveUniversalTurn["driver"], meta: AgentTurnMeta): number;
	applyContextUsage(conv: UniversalConversation, tokens: number | null, contextWindow: number | undefined): void;
	pushSlashCommands(): Promise<void> | void;
	queueWrite(cwd: string, conv: UniversalConversation): void;
	rememberMarkerOrigin(id: string, origin: { conv: UniversalConversation; cwd: string }): void;
	handleAssistantText(conversationId: string, text: string): Promise<void> | void;

	flushSnapshotForConversation(conversationId: string): void;
	cwd?(): string;
	pushSessionsForCwd?(cwd: string): Promise<void> | void;
	refreshSessions(): Promise<void> | void;
	prompt(
		text: string,
		attachments?: unknown,
		queued?: unknown,
		conv?: UniversalConversation,
		mode?: string,
		clientId?: string,
		controllerId?: string,
	): Promise<void | TurnSubmitVerdict> | void;
}

export function finalizeUniversalTurn(host: TurnFinalizeHost, turn: ActiveUniversalTurn, meta?: AgentTurnMeta): void {
	if (host.activeTurn(turn.conv.id) !== turn) return;
	if (turn.checkpointTimer) {
		clearTimeout(turn.checkpointTimer);
		turn.checkpointTimer = null;
	}
	host.cancelQuestions(turn.conv.id, "Turn ended");
	turn.turnTimer.end();
	turn.turnTimer.clear();
	host.onRunEvent({
		type: "run_end",
		conversationId: turn.conv.id,
		clientId: host.clientId(),
		sessionId: turn.conv.driverSessionId,
		runId: turn.runId,
		at: Date.now(),
		text: lastAssistantText(turn.conv.messages),

		...lastAssistantOutcome(turn.conv.messages, { aborted: turn.abortController?.signal?.aborted === true }),
	});
	host.deleteActiveTurn(turn.conv.id);

	noteAcpSubagentTurnEnd(host.acpHost(), turn.conv.id);

	const liveNativeChildren = turn.driver.liveSubagentSessionIds?.() ?? [];

	settleAcpSubagentsAtTurnEnd(host.acpHost(), turn.conv.id, liveNativeChildren, turn.settleSubagents);

	turn.compaction = undefined;
	if (host.activeTurnCount() === 0 && host.snapshotTimer()) {
		clearTimeout(host.snapshotTimer()!);
		host.setSnapshotTimer(null);
	}

	const conv = turn.conv;
	host.flushAssistantStretch(turn);

	closeOrphanToolCalls(conv, turn.stretchStartId, new Set(liveNativeChildren.map(acpSubagentCardId)));

	const stats = host.ensureStats(conv);

	if (meta?.usage) {
		const u = meta.usage;
		stats.tokens.input += u.inputTokens ?? 0;
		stats.tokens.output += u.outputTokens ?? 0;
		stats.tokens.cacheRead += u.cacheReadTokens ?? 0;
		stats.tokens.cacheWrite += u.cacheWriteTokens ?? 0;
		stats.tokens.total = stats.tokens.input + stats.tokens.output;

		stats.cost += host.settleTurnCost(conv, turn.driver, meta);
		const reportedWin = meta.contextWindow ?? u.contextWindow;
		const promptTokens = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
		const turnOutput = u.outputTokens ?? 0;
		const totalCtx = meta.contextTokens ?? u.contextTokens ?? (promptTokens > 0 ? promptTokens + turnOutput : null);

		host.applyContextUsage(conv, totalCtx, reportedWin);
	}

	if (typeof (turn.driver as any).getActiveSessionId === "function") {
		const activeSid = (turn.driver as any).getActiveSessionId();
		if (activeSid && conv.driverSessionId !== activeSid) {
			conv.driverSessionId = activeSid;
		}
	}
	if (turn.driver.consumeSlashCommandsChanged?.()) void host.pushSlashCommands();

	finishTurnTiming(conv);
	conv.updatedAt = Date.now();
	if (!conv.isEphemeral) {
		host.queueWrite(turn.cwd, conv);
	}
	const finalText = turn.markerText;
	if (finalText && finalText.includes("[[")) {
		host.rememberMarkerOrigin(conv.id, { conv, cwd: turn.cwd });
		void host.handleAssistantText(conv.id, finalText);
	}
	host.flushSnapshotForConversation(conv.id);
	void host.refreshSessions();
	if (
		turn.cwd &&
		host.pushSessionsForCwd &&
		(!host.cwd || normalizePathKey(turn.cwd) !== normalizePathKey(host.cwd()))
	) {
		void host.pushSessionsForCwd(turn.cwd);
	}

	const next =
		turn.steeringQueue.length > 0
			? turn.steeringQueue.shift()!
			: turn.followUpQueue.length > 0
				? turn.followUpQueue.shift()!
				: undefined;
	if (!host.isDisposed() && next) {
		host.flushSnapshotForConversation(conv.id);
		void host.prompt(
			next.text,
			next.payloadAttachments ?? next.attachments,
			undefined,
			conv,
			"",
			next.clientId,
			next.controllerId,
		);
	}
}
