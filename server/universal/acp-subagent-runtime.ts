import { randomUUID } from "node:crypto";
import type { AgentEventSink, AgentSubagentInfo, AgentSubagentSink, BaseAgentDriver } from "./driver-base.js";
import type { UiContentBlock, UiMessage, UiTextBlock } from "../../shared/protocol.js";
import type { UniversalConversation, UniversalConversationStats } from "./universal-types.js";
import { CONVERSATION_TOOL_NAME, type SubagentState } from "../subagents.js";
import { pick } from "../i18n.js";
import { applyToolCallArgs, argumentsField, makeToolCallBlock } from "./turn-plan.js";
import { newConversationId } from "../core/runtime/kernel/conversation/new-id.js";

export interface AcpReplayState {
	inFlight: Set<string>;
	attempts: Set<string>;
	promises: Map<string, Promise<unknown>>;
	timer: NodeJS.Timeout | null;
	pending: string | null;
}

export function createAcpReplayState(): AcpReplayState {
	return { inFlight: new Set(), attempts: new Set(), promises: new Map(), timer: null, pending: null };
}

export interface AcpSubagentRuntimeHost {
	conversations: Map<string, UniversalConversation>;

	engine?: string;

	acpReplay: AcpReplayState;
	getActiveConvId(): string;
	setActiveConvId(id: string): void;
	cwd(): string;
	lang(): string;
	currentModel(): string;
	isDisposed(): boolean;
	defaultDriver(): BaseAgentDriver;
	conversationDriverOf(convId: string): BaseAgentDriver | undefined;
	conversationDriver(conv: UniversalConversation): BaseAgentDriver;
	hasActiveTurn(convId: string): boolean;
	emptyStats(): UniversalConversationStats;
	emitConversations(): void;
	flushSnapshot(): void;
	scheduleThrottledSnapshot(forceFull?: boolean): void;
	releaseUiBridge(convId: string): void;

	notifySubagentWaitListeners?(): void;
}

function findAcpSubagentConversation(
	session: AcpSubagentRuntimeHost,
	acpSessionId: string,
): UniversalConversation | undefined {
	for (const conv of session.conversations.values()) {
		if (conv.subagentAcpSessionId === acpSessionId) return conv;
	}
	return undefined;
}

export function acpSubagentCardId(sessionId: string): string {
	return `sa-${sessionId}`;
}

export function subagentContentText(content: unknown[]): string {
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const item = block as Record<string, unknown>;
		if (item.type === "text" && typeof item.text === "string" && item.text.trim()) parts.push(item.text);
	}
	return parts.join("\n").trim();
}

export function subagentStateFlags(info: AgentSubagentInfo): {
	streaming: boolean;
	state: SubagentState;
	error?: string;
	unknown?: boolean;
	requiresAction?: boolean;
} {
	const state = info.state;
	if (!state?.state || state.state === "running") {
		return { streaming: true, state: "running" };
	}
	if (state.state === "requires_action") {
		return { streaming: true, state: "running", requiresAction: true };
	}
	if (state.state === "unknown") return { streaming: false, state: "unknown", unknown: true };
	if (state.state === "idle") {
		if (state.stopReason === "cancelled") return { streaming: false, state: "canceled" };
		if (state.stopReason === "error") {
			return { streaming: false, state: "done", error: state.error?.message ?? "Subagent failed" };
		}
		return { streaming: false, state: "done" };
	}
	return { streaming: false, state: "done" };
}

export interface AcpSubagentCardHost {
	append(block: UiContentBlock): void;
	pushResult(message: UiMessage): void;
	touch(): void;
}

export interface AcpSubagentCard {
	replied: boolean;
	setPrompt(text: string): void;
	reply(text: string): void;
	finish(output?: string, error?: string): void;

	finishUnknown(reason?: string): void;
}

export function makeAcpSubagentCard(
	host: AcpSubagentCardHost,
	childConvId: string,
	info: AgentSubagentInfo,
): AcpSubagentCard {
	const cardId = acpSubagentCardId(info.sessionId);
	const args: Record<string, unknown> = {
		action: "spawn",
		prompt: "",
		type: info.description?.trim() || "general",
		convId: childConvId,

		acpSessionId: info.sessionId,
	};
	const block: UiContentBlock = {
		type: "toolCall",
		id: cardId,
		name: CONVERSATION_TOOL_NAME,
		...argumentsField(args),
	};
	host.append(block);
	let finished = false;
	let result: UiMessage | null = null;
	const card: AcpSubagentCard = {
		replied: false,
		setPrompt(text) {
			const prompt = text.trim();
			if (!prompt) return;
			args.prompt = prompt;
			const next = argumentsField(args);
			if (next.argumentsText === undefined) delete block.argumentsText;
			else block.argumentsText = next.argumentsText;
			host.touch();
		},
		reply(text) {
			card.replied = true;

			if (result) {
				const body = text.trim();
				result.content = body ? [{ type: "text", text: body }] : [];
				result.isError = false;
				host.touch();
				return;
			}
			card.finish(text);
		},
		finish(output, error) {
			if (finished) return;
			finished = true;
			const text = (output ?? error ?? "").trim();
			result = {
				id: `t-${cardId}`,
				role: "toolResult",
				toolCallId: cardId,
				content: text ? [{ type: "text", text }] : [],
				isError: Boolean(error),
				timestamp: Date.now(),
			};
			host.pushResult(result);
			host.touch();
		},
		finishUnknown(reason) {
			if (finished || card.replied) return;
			finished = true;

			const text = reason?.trim() ?? "";
			host.pushResult({
				id: `t-${cardId}`,
				role: "toolResult",
				toolCallId: cardId,
				content: text ? [{ type: "text", text }] : [],
				isError: false,
				timestamp: Date.now(),
			});
			host.touch();
		},
	};
	return card;
}

export function getLiveSubagentsCount(session: AcpSubagentRuntimeHost): number {
	let count = 0;
	for (const conv of session.conversations.values()) {
		if (conv.isSubagent && conv.subagentStreaming) {
			count++;
		}
	}
	return count;
}

export interface AcpSubagentTurnCensus {
	live: number;
	children: Array<{
		depth: number;
		ageMs: number;
		idleMs: number;
		state: SubagentState;
		cancelable: boolean;
	}>;
}

export interface AcpSubagentCensusStats {
	turns: number;
	turnsWithLive: number;
	liveTotal: number;
	maxLive: number;
	last: AcpSubagentTurnCensus | null;
}

const censusBySession = new WeakMap<AcpSubagentRuntimeHost, AcpSubagentCensusStats>();

function censusStatsOf(session: AcpSubagentRuntimeHost): AcpSubagentCensusStats {
	let stats = censusBySession.get(session);
	if (!stats) {
		stats = { turns: 0, turnsWithLive: 0, liveTotal: 0, maxLive: 0, last: null };
		censusBySession.set(session, stats);
	}
	return stats;
}

export function acpSubagentCensusStats(session: AcpSubagentRuntimeHost): AcpSubagentCensusStats {
	return { ...censusStatsOf(session) };
}

export function censusLiveAcpSubagents(
	session: AcpSubagentRuntimeHost,
	rootConvId: string,
	now = Date.now(),
): AcpSubagentTurnCensus {
	const depth = new Map<string, number>([[rootConvId, 0]]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const conv of session.conversations.values()) {
			if (!conv.subagentParentId || depth.has(conv.id)) continue;
			const parentDepth = depth.get(conv.subagentParentId);
			if (parentDepth === undefined) continue;
			depth.set(conv.id, parentDepth + 1);
			grew = true;
		}
	}
	const children: AcpSubagentTurnCensus["children"] = [];
	for (const [id, d] of depth) {
		if (id === rootConvId) continue;
		const conv = session.conversations.get(id);

		if (!conv?.subagentAcpSessionId || !conv.subagentStreaming) continue;
		children.push({
			depth: d,
			ageMs: Math.max(0, now - conv.createdAt),
			idleMs: Math.max(0, now - conv.updatedAt),
			state: conv.subagentState ?? "running",
			cancelable: Boolean(conv.subagentCancelable),
		});
	}
	return { live: children.length, children };
}

function censusLogEnabled(): boolean {
	const raw = process.env.KEEL_ACP_SUBAGENT_CENSUS?.trim().toLowerCase();
	return raw === "1" || raw === "true";
}

export function noteAcpSubagentTurnEnd(session: AcpSubagentRuntimeHost, rootConvId: string): AcpSubagentTurnCensus {
	const census = censusLiveAcpSubagents(session, rootConvId);
	const stats = censusStatsOf(session);
	stats.turns++;
	stats.last = census;
	if (census.live > 0) {
		stats.turnsWithLive++;
		stats.liveTotal += census.live;
		stats.maxLive = Math.max(stats.maxLive, census.live);
	}
	if (censusLogEnabled()) {
		console.info(
			`[acp-subagent] turn-end ${JSON.stringify({
				live: census.live,
				turns: stats.turns,
				turnsWithLive: stats.turnsWithLive,
				liveTotal: stats.liveTotal,
				maxLive: stats.maxLive,
				children: census.children,
			})}`,
		);
	}
	return census;
}

export function ensureAcpSubagentConversation(
	session: AcpSubagentRuntimeHost,
	parentConv: UniversalConversation,
	info: AgentSubagentInfo,
): UniversalConversation {
	const id = newConversationId();
	const existing = findAcpSubagentConversation(session, info.sessionId);
	if (existing) {
		let changed = false;
		const title = info.title?.trim();
		if (title && existing.title !== title) {
			existing.title = title;
			changed = true;
		}
		if (existing.subagentParentId !== parentConv.id) {
			existing.subagentParentId = parentConv.id;
			changed = true;
		}
		if (existing.subagentAcpSessionId !== info.sessionId) {
			existing.subagentAcpSessionId = info.sessionId;
			changed = true;
		}
		if (info.capabilities) {
			const cancelable = Boolean(info.capabilities.cancel);
			if (existing.subagentCancelable !== cancelable) {
				existing.subagentCancelable = cancelable;
				changed = true;
			}
		}
		if (changed) session.emitConversations();
		return existing;
	}
	const now = Date.now();
	const conv: UniversalConversation = {
		id,

		cwd: parentConv.cwd ?? session.cwd(),
		title: info.title?.trim() || info.description?.trim() || pick(session.lang(), "子代理", "Subagent"),
		createdAt: now,
		updatedAt: now,
		messages: [],
		isEphemeral: true,
		isSubagent: true,
		subagentType: info.description?.trim() || "general",
		subagentPrompt: "",
		subagentParentId: parentConv.id,
		...(session.engine ? { subagentParentEngine: session.engine } : {}),
		subagentState: info.replaying ? "unknown" : "running",
		subagentStreaming: !info.replaying,
		subagentReadOnly: true,
		subagentAcpSessionId: info.sessionId,
		subagentCancelable: Boolean(info.capabilities?.cancel),
		subagentUnknown: Boolean(info.replaying),
		stats: session.emptyStats(),
	};
	session.conversations.set(id, conv);
	session.emitConversations();
	return conv;
}

export function createAcpSubagentSink(
	session: AcpSubagentRuntimeHost,
	childConv: UniversalConversation,
	info: AgentSubagentInfo,
	isCurrent: () => boolean,
	card: AcpSubagentCard | null,
): AgentSubagentSink {
	let assistantMsg: UiMessage | null = null;
	let lastText = "";
	const startedTools = new Set<string>();
	const endedTools = new Set<string>();
	const childCards = new Map<string, AcpSubagentCard>();
	const touch = () => {
		childConv.updatedAt = Date.now();
		if (session.getActiveConvId() === childConv.id) session.scheduleThrottledSnapshot(true);
	};
	const ensureAssistant = (): UiMessage => {
		if (!assistantMsg) {
			assistantMsg = {
				id: `a-${Date.now()}-${randomUUID()}`,
				role: "assistant",
				content: [],
				timestamp: Date.now(),
				model: session.currentModel(),
			};
			childConv.messages.push(assistantMsg);
		}
		return assistantMsg;
	};
	const host: AcpSubagentCardHost = {
		append: (block) => {
			ensureAssistant().content.push(block);
		},
		pushResult: (message) => {
			childConv.messages.push(message);
		},
		touch,
	};

	return {
		onState: (next) => {
			if (!isCurrent()) return;
			const flags = subagentStateFlags(next);
			if (next.replaying || flags.unknown) {
				childConv.subagentStreaming = false;
				childConv.subagentState = "unknown";
				childConv.subagentUnknown = true;
				childConv.subagentRequiresAction = false;
			} else {
				childConv.subagentStreaming = flags.streaming;
				childConv.subagentState = flags.state;
				childConv.subagentUnknown = false;
				childConv.subagentRequiresAction = Boolean(flags.requiresAction);
				if (flags.error) childConv.subagentError = flags.error;
				if (flags.state === "canceled") childConv.subagentCanceled = true;
			}
			if (next.title?.trim()) childConv.title = next.title.trim();
			if (next.capabilities) childConv.subagentCancelable = Boolean(next.capabilities.cancel);
			childConv.updatedAt = Date.now();
			session.emitConversations();
			if (session.getActiveConvId() === childConv.id) session.flushSnapshot();

			if (!flags.streaming && !next.replaying) {
				if (card && !card.replied) card.finish(lastText || undefined, flags.error);
				assistantMsg = null;
				lastText = "";

				session.notifySubagentWaitListeners?.();
			}
		},
		onTextDelta: (delta) => {
			if (!isCurrent() || !delta) return;
			lastText += delta;
			const message = ensureAssistant();
			const last = message.content.at(-1);
			if (last?.type === "text") (last as UiTextBlock).text += delta;
			else message.content.push({ type: "text", text: delta });
			touch();
		},
		onThinkingDelta: (delta) => {
			if (!isCurrent() || !delta) return;
			const message = ensureAssistant();
			const last = message.content.at(-1);
			if (last?.type === "thinking") (last as { thinking: string }).thinking += delta;
			else message.content.push({ type: "thinking", thinking: delta });
			touch();
		},
		onToolStart: (callId, toolName, args) => {
			if (!isCurrent() || !callId || startedTools.has(callId)) return;
			startedTools.add(callId);
			ensureAssistant().content.push(makeToolCallBlock(callId, toolName, args));
			touch();
		},
		onToolArgs: (callId, args) => {
			if (!isCurrent() || !callId) return;
			if (applyToolCallArgs(assistantMsg?.content, callId, args)) touch();
		},

		onToolUpdate: () => {},
		onToolEnd: (callId, result) => {
			if (!isCurrent() || !callId || endedTools.has(callId)) return;
			endedTools.add(callId);
			if (!startedTools.has(callId)) {
				startedTools.add(callId);
				ensureAssistant().content.push(makeToolCallBlock(callId, "tool", undefined));
			}
			const text = result.output ?? result.error ?? "";
			childConv.messages.push({
				id: `t-${callId}`,
				role: "toolResult",
				toolCallId: callId,
				content: text ? [{ type: "text", text }] : [],
				isError: Boolean(result.error),
				timestamp: Date.now(),
			});
			touch();
		},
		onMessage: (message) => {
			if (!isCurrent()) return;
			const text = subagentContentText(message.content);
			const mySession = info.sessionId;
			const sender = message.senderSessionId;
			const recipient = message.recipientSessionId;
			if (recipient === mySession && sender !== mySession) {
				if (!text) return;
				childConv.messages.push({
					id: `u-${Date.now()}-${randomUUID()}`,
					role: "user",
					content: [{ type: "text", text }],
					timestamp: Date.now(),
				});
				if (!childConv.subagentPrompt) childConv.subagentPrompt = text;
				assistantMsg = null;
				lastText = "";
				touch();
				return;
			}
			if (sender === mySession && recipient) {
				childCards.get(recipient)?.setPrompt(text);
				return;
			}
			if (recipient === mySession && sender) {
				childCards.get(sender)?.reply(text);
			}
		},
		onSubagentSpawned: (next) => {
			if (!isCurrent()) return undefined;
			const grandConv = ensureAcpSubagentConversation(session, childConv, next);

			const grandCard = makeAcpSubagentCard(host, grandConv.id, next);
			childCards.set(next.sessionId, grandCard);
			return createAcpSubagentSink(session, grandConv, next, isCurrent, grandCard);
		},
	};
}

export function expectedAcpChildConvIds(conv: UniversalConversation): Set<string> {
	const ids = new Set<string>();
	for (const message of conv.messages) {
		for (const block of message.content) {
			if (block.type !== "toolCall" || block.name !== CONVERSATION_TOOL_NAME) continue;
			const text = block.argumentsText;
			if (typeof text !== "string") continue;
			try {
				const args = JSON.parse(text) as { convId?: unknown; acpSessionId?: unknown };
				if (typeof args.convId !== "string") continue;

				if (typeof args.acpSessionId === "string" || args.convId.startsWith("acp-sa-")) ids.add(args.convId);
			} catch {}
		}
	}
	return ids;
}

export function scheduleAcpReplay(session: AcpSubagentRuntimeHost, convId: string): void {
	if (session.isDisposed()) return;
	if (session.acpReplay.timer) clearTimeout(session.acpReplay.timer);
	session.acpReplay.pending = convId;
	session.acpReplay.timer = setTimeout(() => {
		session.acpReplay.timer = null;
		const id = session.acpReplay.pending;
		session.acpReplay.pending = null;
		if (id) maybeReplayAcpSubagents(session, id);
	}, 250);
	session.acpReplay.timer.unref?.();
}

export function maybeReplayAcpSubagents(session: AcpSubagentRuntimeHost, convId: string): void {
	if (session.isDisposed()) return;
	const conv = session.conversations.get(convId);
	if (!conv || conv.isSubagent || !conv.driverSessionId) return;
	if (session.hasActiveTurn(conv.id)) return;
	const expected = expectedAcpChildConvIds(conv);
	if (expected.size === 0) return;
	for (const id of expected) {
		if (session.conversations.has(id)) return;
	}
	const key = `${conv.id}:${conv.driverSessionId}`;
	if (session.acpReplay.inFlight.has(key) || session.acpReplay.attempts.has(key)) return;
	const known = session.conversationDriverOf(conv.id) ?? session.defaultDriver();
	if (known.capabilities.supportsSubagents !== true) return;
	const driver = session.conversationDriver(conv);
	if (driver.capabilities.supportsSubagents !== true) return;
	const isCurrent = () => !session.isDisposed() && session.conversations.has(conv.id);
	const sink: AgentEventSink = {
		onTextDelta: () => {},
		onThinkingDelta: () => {},
		onToolStart: () => {},
		onToolUpdate: () => {},
		onToolEnd: () => {},
		onTurnComplete: () => {},
		onError: () => {},
		supportsApproval: false,
		onSubagentReset: () => {
			if (isCurrent()) removeAcpSubagentConversations(session, conv.id);
		},
		onSubagentSpawned: (info) => {
			if (!isCurrent()) return undefined;
			const childConv = ensureAcpSubagentConversation(session, conv, info);
			return createAcpSubagentSink(session, childConv, info, isCurrent, null);
		},

		onSubagentMessage: () => {},
	};
	const replay = driver.replaySession?.(conv.driverSessionId, sink);
	if (!replay) return;
	session.acpReplay.attempts.add(key);
	session.acpReplay.inFlight.add(key);
	const tracked = replay
		.then((outcome) => {
			session.acpReplay.inFlight.delete(key);
			if (outcome === "replayed") {
				session.emitConversations();
				session.flushSnapshot();
				return;
			}
			session.acpReplay.attempts.delete(key);

			if (outcome === "failed") removeAcpSubagentConversations(session, conv.id);
		})
		.catch(() => {
			session.acpReplay.inFlight.delete(key);
			session.acpReplay.attempts.delete(key);
			removeAcpSubagentConversations(session, conv.id);
		})
		.finally(() => {
			if (session.acpReplay.promises.get(conv.id) === tracked) session.acpReplay.promises.delete(conv.id);
		});
	session.acpReplay.promises.set(conv.id, tracked);
}

type AcpDeferredSettle = (reason?: string) => void;

const deferredSettlesBySession = new WeakMap<AcpSubagentRuntimeHost, Map<string, Set<AcpDeferredSettle>>>();

function deferredSettlesOf(session: AcpSubagentRuntimeHost): Map<string, Set<AcpDeferredSettle>> {
	let map = deferredSettlesBySession.get(session);
	if (!map) {
		map = new Map();
		deferredSettlesBySession.set(session, map);
	}
	return map;
}

export function settleAcpSubagentsAtTurnEnd(
	session: AcpSubagentRuntimeHost,
	rootConvId: string,
	liveChildIds: readonly string[],
	settle: AcpDeferredSettle | undefined,
): void {
	if (!settle) return;
	if (liveChildIds.length === 0) {
		settle();
		deferredSettlesOf(session).delete(rootConvId);
		return;
	}
	const map = deferredSettlesOf(session);
	let settlers = map.get(rootConvId);
	if (!settlers) {
		settlers = new Set();
		map.set(rootConvId, settlers);
	}
	settlers.add(settle);
}

export function runDeferredAcpSettles(session: AcpSubagentRuntimeHost, rootConvId: string, reason?: string): void {
	const map = deferredSettlesOf(session);
	const settlers = map.get(rootConvId);
	if (!settlers) return;
	map.delete(rootConvId);
	for (const settle of settlers) settle(reason);
}

export function dropDeferredAcpSettles(session: AcpSubagentRuntimeHost, rootConvId: string): void {
	deferredSettlesOf(session).delete(rootConvId);
}

export function removeAcpSubagentConversations(session: AcpSubagentRuntimeHost, rootConvId: string): void {
	const remove = new Set<string>();
	let changed = true;
	while (changed) {
		changed = false;
		for (const conv of session.conversations.values()) {
			if (!conv.subagentParentId || remove.has(conv.id)) continue;
			if (conv.subagentParentId === rootConvId || remove.has(conv.subagentParentId)) {
				remove.add(conv.id);
				changed = true;
			}
		}
	}
	if (remove.size === 0) return;
	for (const id of remove) {
		session.conversations.delete(id);
		session.releaseUiBridge(id);
	}

	if (remove.has(session.getActiveConvId())) session.setActiveConvId(rootConvId);
	session.emitConversations();
	session.flushSnapshot();
}

export function markAcpSubagentDescendantsUnknown(
	session: AcpSubagentRuntimeHost,
	rootConvId: string,
	reason?: string,
): void {
	const descendants = new Set<string>();
	let changed = true;
	while (changed) {
		changed = false;
		for (const conv of session.conversations.values()) {
			if (!conv.subagentParentId || descendants.has(conv.id)) continue;
			if (conv.subagentParentId === rootConvId || descendants.has(conv.subagentParentId)) {
				descendants.add(conv.id);
				changed = true;
			}
		}
	}
	let touched = false;
	for (const id of descendants) {
		const conv = session.conversations.get(id);

		if (!conv?.subagentStreaming || !conv.subagentReadOnly) continue;
		conv.subagentStreaming = false;
		conv.subagentState = "unknown";
		conv.subagentUnknown = true;
		if (reason) conv.subagentError = reason;
		conv.updatedAt = Date.now();
		touched = true;
	}
	if (touched) {
		session.emitConversations();
		session.flushSnapshot();
	}
}
