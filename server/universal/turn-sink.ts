import { randomUUID } from "node:crypto";
import type { PlanStep, UiContentBlock, UiMessage, UiTextBlock } from "../../shared/protocol.js";
import type { AskUserPort } from "../core/runtime/adapters/tools/ask-question.js";
import type { ContextWindowSource } from "../core/runtime/context-usage-percent.js";
import { pick } from "../i18n.js";
import { stripMarkers } from "../markers/index.js";
import {
	createAcpSubagentSink,
	dropDeferredAcpSettles,
	ensureAcpSubagentConversation,
	makeAcpSubagentCard,
	markAcpSubagentDescendantsUnknown,
	removeAcpSubagentConversations,
	runDeferredAcpSettles,
	subagentContentText,
	type AcpSubagentCard,
	type AcpSubagentCardHost,
	type AcpSubagentRuntimeHost,
} from "./acp-subagent-runtime.js";
import type {
	AgentCompactionSummaryChunk,
	AgentCompactionUpdate,
	AgentEventSink,
	AgentTurnMeta,
	BaseAgentDriver,
} from "./driver-base.js";
import { unwrapInternalMcpToolName } from "./internal-mcp.js";
import type { UniversalSessionStore } from "./session-store.js";
import { applyToolCallArgs, makeToolCallBlock, type ActiveUniversalTurn } from "./turn-plan.js";
import type { UniversalConversation } from "./universal-types.js";

export interface UniversalTurnSinkHost {
	currentModel: string;
	store: UniversalSessionStore;
	lang: string;
	activeTurns: Map<string, ActiveUniversalTurn>;
	acpHost(): AcpSubagentRuntimeHost;
	flushSnapshot(forceFull?: boolean): void;
	scheduleThrottledSnapshot(forceFull?: boolean): void;
	emitDelta(turn: ActiveUniversalTurn, event: { type: string; contentIndex?: number; delta?: string }): void;
	scheduleTurnCheckpoint(turn: ActiveUniversalTurn): void;
	checkpointTurn(turn: ActiveUniversalTurn): void;
	finalizeTurn(turn: ActiveUniversalTurn, meta?: AgentTurnMeta): void;
	attachTurnError(turn: ActiveUniversalTurn, errText: string): void;
	applyContextUsage(
		conv: UniversalConversation,
		tokens: number | null,
		contextWindow?: number,
		source?: ContextWindowSource,
	): void;
	handleCompactionUpdate(turn: ActiveUniversalTurn, update: AgentCompactionUpdate): void;
	handleCompactionSummaryChunk(turn: ActiveUniversalTurn, chunk: AgentCompactionSummaryChunk): void;
	updatePlan(steps: PlanStep[], activeStepId?: string | null, conversationId?: string): void;
	updatePlanMarkdown(markdown: string | null, conversationId?: string): void;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	requestApproval(
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
		driver: BaseAgentDriver,
		opts?: {
			idPrefix?: string;
			reason?: string;
			reasonEn?: string;
			conversationTitle?: string;
			suggestions?: unknown[];
			conversationId?: string;
		},
	): void;
	askUserForConversation(conversationId: string): AskUserPort;
}

export interface UniversalTurnSinkOptions {
	isReachable: () => boolean;
	driver: BaseAgentDriver;
}

export function createUniversalTurnSink(
	host: UniversalTurnSinkHost,
	conv: UniversalConversation,
	turn: ActiveUniversalTurn,
	{ isReachable, driver }: UniversalTurnSinkOptions,
): AgentEventSink {
	const rootSubagentCards = new Map<string, AcpSubagentCard>();

	const appendRootBlock = (block: UiContentBlock): void => {
		if (turn.streamingMessage) {
			turn.streamingMessage.content.push(block);
			return;
		}
		conv.messages.push({
			id: `a-${Date.now()}-${randomUUID()}`,
			role: "assistant",
			content: [block],
			timestamp: Date.now(),
			model: host.currentModel,
		});
		if (!conv.isEphemeral) host.store.queueWrite(turn.cwd, conv);
		host.flushSnapshot();
	};
	const rootCardHost: AcpSubagentCardHost = {
		append: (block) => {
			appendRootBlock(block);
		},
		pushResult: (message) => {
			if (host.activeTurns.get(conv.id) === turn) {
				turn.pendingToolResults.push(message);
				return;
			}
			conv.messages.push(message);
			if (!conv.isEphemeral) host.store.queueWrite(turn.cwd, conv);
			host.flushSnapshot();
		},
		touch: () => host.flushSnapshot(),
	};
	const settleAcpSubagents = (reason?: string) => {
		for (const card of rootSubagentCards.values()) card.finishUnknown(reason);
		markAcpSubagentDescendantsUnknown(host.acpHost(), conv.id, reason);
	};
	turn.settleSubagents = settleAcpSubagents;

	return {
		onSessionStarted: (sessionId) => {
			conv.driverSessionId = sessionId;
			turn.turnTimer.setSessionId(sessionId);
			if (!conv.isEphemeral) host.store.queueWrite(turn.cwd, conv);
		},
		onThinkingDelta: (delta: string) => {
			if (!delta) return;
			turn.modelRetries = undefined;
			turn.turnTimer.first();
			turn.streamingThinking += delta;
			if (!turn.streamingMessage) return;
			const lastBlock = turn.streamingMessage.content.at(-1);
			if (lastBlock?.type === "thinking") {
				lastBlock.thinking += delta;
			} else {
				turn.streamingMessage.content.push({ type: "thinking", thinking: delta });
			}
			host.emitDelta(turn, {
				type: "thinking_delta",
				delta,
				contentIndex: turn.streamingMessage.content.length - 1,
			});
			host.scheduleTurnCheckpoint(turn);
		},
		onTextDelta: (delta: string) => {
			if (delta) {
				turn.modelRetries = undefined;
				turn.turnTimer.first();
			}
			turn.streamingText += delta;
			if (!turn.streamingMessage) return;
			const lastBlock = turn.streamingMessage.content[turn.streamingMessage.content.length - 1];
			const hasMarker = turn.streamingBlockRaw.includes("[[") || delta.includes("[[");
			if (lastBlock && lastBlock.type === "text" && !lastBlock.truncated) {
				turn.streamingBlockRaw += delta;
				if (hasMarker) {
					(lastBlock as UiTextBlock).text = stripMarkers(turn.streamingBlockRaw, {
						stripTrailingIncomplete: true,
					});
					host.scheduleThrottledSnapshot();
					host.scheduleTurnCheckpoint(turn);
					return;
				}
				(lastBlock as UiTextBlock).text += delta;
			} else {
				turn.streamingBlockRaw = delta;
				const text = hasMarker ? stripMarkers(delta, { stripTrailingIncomplete: true }) : delta;
				turn.streamingMessage.content.push({ type: "text", text });
				if (hasMarker) {
					host.scheduleThrottledSnapshot();
					host.scheduleTurnCheckpoint(turn);
					return;
				}
			}
			host.emitDelta(turn, {
				type: "text_delta",
				delta,
				contentIndex: turn.streamingMessage.content.length - 1,
			});
			host.scheduleTurnCheckpoint(turn);
		},
		onToolStart: (callId: string, toolName: string, args: Record<string, unknown>) => {
			turn.modelRetries = undefined;
			turn.pendingToolCalls += 1;
			turn.turnTimer.first();
			if (!turn.streamingMessage) return;
			const displayToolName = unwrapInternalMcpToolName(toolName);
			const toolBlock: UiContentBlock = makeToolCallBlock(callId, displayToolName, args);
			turn.streamingMessage.content.push(toolBlock);
			host.flushSnapshot();
		},
		onToolArgs: (callId: string, args: Record<string, unknown>) => {
			if (applyToolCallArgs(turn.streamingMessage?.content, callId, args)) {
				host.scheduleThrottledSnapshot();
			}
		},
		onToolEnd: (callId: string, result: { output?: string; error?: string }) => {
			turn.pendingToolCalls = Math.max(0, turn.pendingToolCalls - 1);
			if (turn.pendingToolCalls === 0) {
				if (turn.turnTimer.isActive) turn.turnTimer.end();
				turn.turnTimer.start();
			}
			const toolMsg: UiMessage = {
				id: `t-${callId}`,
				role: "toolResult",
				toolCallId: callId,
				content: [{ type: "text", text: result.output ?? result.error ?? "" }],
				isError: Boolean(result.error),
				timestamp: Date.now(),
			};
			turn.pendingToolResults.push(toolMsg);
			host.scheduleThrottledSnapshot();
			host.checkpointTurn(turn);
		},
		onTurnComplete: (meta) => {
			host.finalizeTurn(turn, meta);
		},

		onUsageUpdate: (usage) => {
			if (usage.contextTokens === undefined) return;
			host.applyContextUsage(conv, usage.contextTokens, usage.contextWindow);
			host.scheduleThrottledSnapshot();
		},
		onCompactionUpdate: (update) => host.handleCompactionUpdate(turn, update),
		onCompactionSummaryChunk: (chunk) => host.handleCompactionSummaryChunk(turn, chunk),
		onPlanUpdate: (steps) => {
			host.updatePlan(steps, undefined, conv.id);
		},
		onPlanMarkdownUpdate: (markdown) => {
			host.updatePlanMarkdown(markdown, conv.id);
		},
		onRetry: (info) => {
			turn.modelRetries = { attempt: info.attempt, maxAttempts: info.maxRetries };
			const detail = info.errorMessage.length > 120 ? `${info.errorMessage.slice(0, 117)}…` : info.errorMessage;
			const seconds = Math.max(1, Math.round(info.delayMs / 1000));
			host.emitNotice(
				"info",
				`模型请求失败，${seconds} 秒后重试 (${info.attempt}/${info.maxRetries})：${detail}`,
				`Model request failed, retrying in ${seconds}s (${info.attempt}/${info.maxRetries}): ${detail}`,
			);
		},
		onError: (err) => {
			const errText = typeof err === "string" ? err : err.message;
			host.emitNotice("error", `执行出错: ${errText}`, `Execution error: ${errText}`);

			host.attachTurnError(turn, errText);
			host.finalizeTurn(turn);
		},
		onSubagentReset: () => {
			rootSubagentCards.clear();
			dropDeferredAcpSettles(host.acpHost(), conv.id);
			removeAcpSubagentConversations(host.acpHost(), conv.id);
		},
		onSubagentSpawned: (info) => {
			const childConv = ensureAcpSubagentConversation(host.acpHost(), conv, info);
			let card: AcpSubagentCard | null = null;
			if (!info.replaying) {
				card = makeAcpSubagentCard(rootCardHost, childConv.id, info);
				rootSubagentCards.set(info.sessionId, card);
			}
			return createAcpSubagentSink(host.acpHost(), childConv, info, isReachable, card);
		},
		onSubagentMessage: (message) => {
			if (message.replaying) return;
			const rootSessionId = conv.driverSessionId;
			if (!rootSessionId) return;
			const text = subagentContentText(message.content);
			if (message.senderSessionId === rootSessionId && message.recipientSessionId) {
				rootSubagentCards.get(message.recipientSessionId)?.setPrompt(text);
			} else if (message.recipientSessionId === rootSessionId && message.senderSessionId) {
				rootSubagentCards.get(message.senderSessionId)?.reply(text);
			}
		},
		onSubagentClosed: (reason) => {
			const why =
				reason === "connection-lost"
					? pick(host.lang, "与引擎的连接中断，子代理结果未知", "Engine connection lost; subagent result unknown")
					: reason === "abort" || reason === "dispose"
						? pick(
								host.lang,
								"父回合已中止或会话关闭，子代理结果未知",
								"Parent turn aborted or conversation closed; subagent result unknown",
							)
						: undefined;
			runDeferredAcpSettles(host.acpHost(), conv.id, why);
			markAcpSubagentDescendantsUnknown(host.acpHost(), conv.id, why);
		},

		supportsApproval: true,
		onAskUserQuestions: (questions, signal) => host.askUserForConversation(conv.id).askUser(questions, signal),
		onApprovalRequest: (requestId, toolName, params, options) => {
			const subagentTitle = options?.subagentTitle?.trim();
			host.requestApproval(requestId, toolName, params, driver, {
				idPrefix: `ua-${conv.id}-`,
				suggestions: options?.suggestions,
				conversationId: conv.id,
				...(subagentTitle
					? {
							reason: `子代理请求执行（${subagentTitle}）`,
							reasonEn: `Subagent request (${subagentTitle})`,
							conversationTitle: subagentTitle,
						}
					: {}),
			});
		},
	};
}
