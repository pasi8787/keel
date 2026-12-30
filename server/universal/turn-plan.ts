import type { BaseAgentDriver } from "./driver-base.js";
import type { QueuedMessageEntry } from "../queue-utils.js";
import type { UiContentBlock, UiMessage, UiToolCallBlock } from "../../shared/protocol.js";
import type { UniversalConversation } from "./universal-types.js";
import type { PluginTurnTimer } from "../core/runtime/plugin-run-timing.js";
import { formatToolArgumentsText } from "../../shared/tool-args-text.js";
import { danglingToolResultText, findDanglingToolCalls } from "../core/runtime/dangling-tools.js";
import { classifyModelError, modelErrorReport } from "../core/runtime/model-error.js";
import { messageTextWithQuotes } from "../../shared/text-quote.js";
import { planLiveDelivery, type LiveDeliveryPlan } from "./live-delivery.js";

export const MAX_REBUILT_CONTEXT_CHARS = 64_000;

export function buildRebuiltContext(messages: readonly UiMessage[]): string {
	const lines: string[] = [];
	for (const message of messages) {
		const body = messageTextWithQuotes(message).trim();
		if (!body) continue;
		lines.push(`[${message.role}] ${body}`);
	}
	if (lines.length === 0) return "";
	let joined = lines.join("\n");
	if (joined.length > MAX_REBUILT_CONTEXT_CHARS) {
		joined = `...[earlier context truncated]\n${joined.slice(-MAX_REBUILT_CONTEXT_CHARS)}`;
	}
	return `Previous conversation context:\n${joined}`;
}

export function argumentsField(args: unknown): { argumentsText?: string } {
	const text = formatToolArgumentsText(args);
	return text === undefined ? {} : { argumentsText: text };
}

export function makeToolCallBlock(id: string, name: string, args: unknown): UiToolCallBlock {
	return { type: "toolCall", id, name, ...argumentsField(args) };
}

export function applyToolCallArgs(
	blocks: UiContentBlock[] | undefined,
	callId: string,
	args: Record<string, unknown>,
): boolean {
	const block = blocks?.find((item): item is UiToolCallBlock => item.type === "toolCall" && item.id === callId);
	if (!block) return false;
	const next = argumentsField(args);
	if (next.argumentsText === undefined) delete block.argumentsText;
	else block.argumentsText = next.argumentsText;
	return true;
}

export interface ActiveCompaction {
	id: string;
	reason: string;
	startedAt: number;
	summary: string;
	tokensBefore?: number;
}

export interface ActiveUniversalTurn {
	conv: UniversalConversation;
	cwd: string;
	driver: BaseAgentDriver;
	streamingMessage: UiMessage | null;
	streamingThinking: string;
	streamingText: string;
	streamingBlockRaw: string;

	markerText: string;

	steeringInFlight: boolean;

	stretchStartId?: string;
	pendingToolResults: UiMessage[];
	steeringQueue: QueuedMessageEntry[];
	followUpQueue: QueuedMessageEntry[];
	pendingToolCalls: number;
	runId: string;
	turnTimer: PluginTurnTimer;
	abortController: AbortController;
	checkpointTimer?: ReturnType<typeof setTimeout> | null;
	settleSubagents?: () => void;

	manualCompact?: boolean;

	compaction?: ActiveCompaction;

	controllerId?: string;

	modelRetries?: { attempt: number; maxAttempts: number };
}

export function closeOrphanToolCalls(
	conv: UniversalConversation,
	turnStartId?: string,
	skipToolCallIds?: ReadonlySet<string>,
): number {
	const start = turnStartId ? conv.messages.findIndex((m) => m.id === turnStartId) : -1;
	if (start < 0) return 0;
	const dangling = findDanglingToolCalls(conv.messages.slice(start)).filter(
		(call) => !skipToolCallIds?.has(call.toolCallId),
	);
	if (dangling.length === 0) return 0;
	const text = danglingToolResultText("interrupted");
	for (const call of dangling) {
		conv.messages.push({
			id: `t-${call.toolCallId}`,
			role: "toolResult",
			toolCallId: call.toolCallId,
			content: [{ type: "text", text }],
			isError: true,
			timestamp: Date.now(),
		});
	}
	return dangling.length;
}

const pendingAfterInterrupt = new Map<string, QueuedMessageEntry[]>();

export function stashQueueAfterInterrupt(conversationId: string, entries: readonly QueuedMessageEntry[]): void {
	if (entries.length === 0) return;
	pendingAfterInterrupt.set(conversationId, [...(pendingAfterInterrupt.get(conversationId) ?? []), ...entries]);
}

export function takeQueueAfterInterrupt(conversationId: string): QueuedMessageEntry[] {
	const entries = pendingAfterInterrupt.get(conversationId) ?? [];
	pendingAfterInterrupt.delete(conversationId);
	return entries;
}

export function canSteerTurn(turn: ActiveUniversalTurn): boolean {
	return turn.driver.getEngineCapabilities?.().steer !== false;
}

export function makeTurnErrorMessage(input: {
	readonly id: string;
	readonly errText: string;
	readonly now: number;
	readonly model?: string;
	readonly retries?: { attempt: number; maxAttempts: number };
}): UiMessage {
	const report = modelErrorReport(classifyModelError(input.errText));
	return {
		id: input.id,
		role: "assistant",
		content: [],
		timestamp: input.now,
		...(input.model ? { model: input.model } : {}),
		stopReason: "error",
		errorMessage: input.errText,
		errorInfo: input.retries ? { ...report, retries: input.retries } : report,
	};
}

export interface TurnOpenInput {
	subagentReadOnly: boolean;

	switchingProject: boolean;
	disposed: boolean;
	abortRequested: boolean;

	activeTurn?: ActiveUniversalTurn;

	queueRequested?: boolean;
	interruptRequested?: boolean;

	isSlash?: boolean;
}

export type TurnOpenPlan =
	| { kind: "read-only" }
	| { kind: "stop" }
	| { kind: "queue-follow-up" }
	| { kind: "abort-resend" }
	| { kind: "deliver"; delivery: LiveDeliveryPlan }
	| { kind: "proceed" };

function deliveryState(turn: ActiveUniversalTurn, isSlash: boolean, canInject: boolean) {
	return {
		isSlash,
		canInject,
		injectPreempts: turn.driver.steerPreempts,
		pendingToolCalls: turn.pendingToolCalls,
		steerQueueDepth: turn.steeringQueue.length,
		followUpQueueDepth: turn.followUpQueue.length,
		steeringInFlight: turn.steeringInFlight,
	};
}

export function planTurnOpen(input: TurnOpenInput): TurnOpenPlan {
	if (input.subagentReadOnly) return { kind: "read-only" };
	if (input.switchingProject || input.disposed || input.abortRequested) return { kind: "stop" };
	const turn = input.activeTurn;
	if (!turn) return { kind: "proceed" };
	if (input.queueRequested === true) return { kind: "queue-follow-up" };
	if (input.interruptRequested === true) return { kind: "abort-resend" };
	return {
		kind: "deliver",
		delivery: planLiveDelivery(deliveryState(turn, input.isSlash === true, canSteerTurn(turn))),
	};
}

export function planAfterFailedInject(turn: ActiveUniversalTurn, isSlash: boolean): LiveDeliveryPlan {
	return planLiveDelivery(deliveryState(turn, isSlash, false));
}

export interface ModelFallbackInput {
	currentModel: string;

	hasModels: boolean;

	isCompatible: boolean;

	fallback: string | undefined;
}

export interface ModelFallbackPlan {
	switchTo: string | null;
}

export function planModelFallback(input: ModelFallbackInput): ModelFallbackPlan {
	if (!input.hasModels || input.isCompatible) return { switchTo: null };
	const fallback = input.fallback;
	if (!fallback || fallback === input.currentModel) return { switchTo: null };
	return { switchTo: fallback };
}

export interface IngestPlanInput {
	text: string;

	messages: readonly UiMessage[];

	isDefaultTitle: boolean;

	isEphemeral?: boolean;

	hasDriverSessionId: boolean;

	pendingContextRebuild?: boolean;

	rebuiltContext: string;

	attachmentCount: number;
}

export interface IngestPlan {
	title: string | null;

	rebuiltContext: string;

	clearPendingContextRebuild: boolean;

	appendAttachmentCards: boolean;

	saveConversation: boolean;

	clearDraft: boolean;

	emitConversations: boolean;

	refreshSessions: boolean;
}

export function planIngest(input: IngestPlanInput): IngestPlan {
	const hasUserMessages = input.messages.some((m) => m.role === "user");
	const trimmed = input.text.trim().replace(/\s+/g, " ");
	const title =
		input.isDefaultTitle && !hasUserMessages && trimmed
			? trimmed.length > 30
				? `${trimmed.slice(0, 30)}…`
				: trimmed
			: null;
	const rebuiltContext =
		input.rebuiltContext ||
		(!input.hasDriverSessionId && input.pendingContextRebuild && input.messages.length > 0
			? buildRebuiltContext(input.messages)
			: "");
	return {
		title,
		rebuiltContext,
		clearPendingContextRebuild: input.pendingContextRebuild === true,
		appendAttachmentCards: input.attachmentCount > 0,
		saveConversation: !input.isEphemeral,
		clearDraft: true,
		emitConversations: true,
		refreshSessions: title !== null,
	};
}
