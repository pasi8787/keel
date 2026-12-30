import { describe, expect, it } from "vitest";
import { createOptimisticQueueTracker } from "../../../optimistic-queue";
import type { ServerMessage, UiMessage, UiState } from "../../../types";
import type { ChatState } from "../types";
import { reduceSnapshots } from "./snapshots";

function ui(id: string, sessionFile = ""): UiState {
	return {
		clientId: "c",
		cwd: "/w",
		sessionId: id,
		...(sessionFile ? { sessionFile } : {}),
		conversationId: id,
		rev: 1,
		messages: [],
		streamingMessage: null,
		isStreaming: false,
		model: null,
		thinkingLevel: "off",
		availableThinkingLevels: [],
		queue: { steering: [], followUp: [] },
		tools: [],
		version: 1,
		piConfigured: true,
		piAgentInstalled: true,
		stats: {
			totalMessages: 0,
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: null, contextWindow: 0, percent: null },
		},
		pendingQuestion: null,
		bot: null,
	} as UiState;
}

function stateOf(partial: Partial<ChatState> = {}): ChatState {
	return {
		ready: true,
		state: null,
		cachedStates: {},
		cachedStateOrder: [],
		transition: null,
		reaskConversationId: null,
		approval: null,
		approvals: [],
		activeConversationId: "",
		liveOutputs: new Map(),
		toolStatuses: new Map(),
		optimisticQueue: createOptimisticQueueTracker(),
		...partial,
	} as ChatState;
}

describe("reduceSnapshots · 导航目标过滤", () => {
	it("切换会话途中迟到的旧会话快照只回填缓存，不覆盖当前画面", () => {
		const current = ui("a");
		const state = stateOf({
			state: current,
			activeConversationId: "a",
			transition: {
				kind: "session",
				target: "/sessions/b.jsonl",
				progress: 30,
				textKey: "transitionStreamingSession",
				startedAt: 1,
			} as any,
		});
		const stale = ui("old", "/sessions/old.jsonl");
		const next = reduceSnapshots(state, { type: "snapshot", state: stale })!;
		expect(next.state?.conversationId).toBe("a");
		expect(next.activeConversationId).toBe("a");
		expect(next.cachedStates?.old?.conversationId).toBe("old");
	});

	it("目标会话快照正常落地并结束缓存态", () => {
		const state = stateOf({
			state: ui("a"),
			activeConversationId: "a",
			transition: {
				kind: "session",
				target: "/sessions/b.jsonl",
				progress: 60,
				textKey: "transitionStreamingSession",
				startedAt: 1,
			} as any,
		});
		const target = ui("b", "/sessions/b.jsonl");
		const next = reduceSnapshots(state, { type: "snapshot", state: target })!;
		expect(next.state?.conversationId).toBe("b");
		expect(next.activeConversationId).toBe("b");
		expect(next.stateFromCache).toBe(false);
	});
});

function cacheMessage(id: string): UiMessage {
	return { id, role: "user", content: [{ type: "text", text: id }] };
}

function cacheStateOf(conversationId: string, rev: number, messages: UiMessage[]): UiState {
	return {
		conversationId,
		sessionId: conversationId,
		rev,
		version: rev,
		messages,
		streamingMessage: null,
		isStreaming: false,
		queue: { steering: [], followUp: [] },
	} as unknown as UiState;
}

function cacheChatOf(): ChatState {
	const active = cacheStateOf("a", 1, [cacheMessage("a1")]);
	const cached = cacheStateOf("b", 1, [cacheMessage("b1")]);
	return {
		state: active,
		cachedStates: { a: active, b: cached },
		cachedStateOrder: ["a", "b"],
		activeConversationId: "a",
		liveOutputs: new Map(),
		toolStatuses: new Map(),
		optimisticQueue: createOptimisticQueueTracker(),
	} as unknown as ChatState;
}

function cacheDelta(
	rev: number,
	baseRev: number,
	appended: UiMessage[],
): Extract<ServerMessage, { type: "snapshot_delta" }> {
	return {
		type: "snapshot_delta",
		conversationId: "b",
		rev,
		baseRev,
		appended,
		state: { conversationId: "b", sessionId: "b", rev, version: rev } as UiState,
		cacheOnly: true,
	};
}

describe("reduceSnapshots · 后台完成帧只刷新缓存", () => {
	it("全量缓存帧更新后台会话，不切当前对话也不改变缓存顺序", () => {
		const before = cacheChatOf();
		const next = reduceSnapshots(before, {
			type: "snapshot",
			state: cacheStateOf("b", 2, [cacheMessage("b1"), cacheMessage("b2")]),
			cacheOnly: true,
		})!;

		expect(next.state).toBe(before.state);
		expect(next.activeConversationId).toBe("a");
		expect(next.cachedStateOrder).toEqual(["a", "b"]);
		expect(next.cachedStates?.b.messages.map((m) => m.id)).toEqual(["b1", "b2"]);
	});

	it("增量缓存帧接着后台会话基线追加，过期帧被忽略", () => {
		const before = cacheChatOf();
		const afterDelta = reduceSnapshots(before, {
			type: "snapshot_delta",
			msg: cacheDelta(2, 1, [cacheMessage("b2")]),
			cacheOnly: true,
		})!;
		expect(afterDelta.cachedStates?.b.messages.map((m) => m.id)).toEqual(["b1", "b2"]);

		const stale = reduceSnapshots(afterDelta, {
			type: "snapshot_delta",
			msg: cacheDelta(3, 1, [cacheMessage("b3")]),
			cacheOnly: true,
		})!;
		expect(stale).toBe(afterDelta);
	});

	it("后台帧到达时用户已切到该会话，则正常更新当前状态", () => {
		const before = cacheChatOf();
		const switched = reduceSnapshots(before, { type: "switch_cached_state", conversationId: "b" })!;
		const next = reduceSnapshots(switched, {
			type: "snapshot",
			state: cacheStateOf("b", 2, [cacheMessage("b1"), cacheMessage("b2")]),
			cacheOnly: true,
		})!;
		expect(next.state?.conversationId).toBe("b");
		expect(next.state?.messages.map((m) => m.id)).toEqual(["b1", "b2"]);
		expect(next.stateFromCache).toBe(false);
	});
});

describe("reduceSnapshots · 迟到的旧整帧不回滚画面", () => {
	function streamState(rev: number, text: string): UiState {
		const base = ui("a");
		return {
			...base,
			rev,
			isStreaming: true,
			streamingMessage: {
				id: "stream-1",
				role: "assistant",
				content: [{ type: "text", text }],
				timestamp: 1,
			} as UiMessage,
		};
	}

	it("同一对话里 rev 更小的整帧被丢弃，已经画出来的最终回复不会退回上一拍", () => {
		const applied = reduceSnapshots(stateOf({ activeConversationId: "a" }), {
			type: "snapshot",
			state: streamState(10, "最终回复"),
		})!;
		const stale = streamState(7, "");
		const next = reduceSnapshots(applied, { type: "snapshot", state: stale })!;
		expect(next).toBe(applied);
		expect(next.state?.streamingMessage?.content[0]).toEqual({ type: "text", text: "最终回复" });
	});

	it("同一对话里更大的 rev 正常落地并推进水位", () => {
		const state = stateOf({ state: streamState(10, "最终"), activeConversationId: "a" });
		const fresh = streamState(11, "最终回复");
		const next = reduceSnapshots(state, { type: "snapshot", state: fresh })!;
		expect(next.state).toBe(fresh);
		expect(next.snapshotRevFloor).toEqual({ epoch: 0, rev: 11, conversationId: "a" });
	});

	it("重连后服务端 rev 从 1 重开，新纪元的整帧不被水位挡住", () => {
		const applied = reduceSnapshots(stateOf({ state: streamState(10, "旧"), activeConversationId: "a" }), {
			type: "snapshot",
			state: streamState(12, "旧"),
		})!;
		const ready = reduceSnapshots(applied, { type: "ready", connectionEpoch: 1 } as never)!;
		const reconnect = streamState(1, "重连后的画面");
		const next = reduceSnapshots({ ...ready, ready: true } as ChatState, {
			type: "snapshot",
			state: reconnect,
		})!;
		expect(next.state).toBe(reconnect);
	});

	it("切到别的对话时不受上一个对话的水位约束", () => {
		const state = stateOf({
			state: { ...streamState(10, "a 对话") },
			activeConversationId: "a",
			snapshotRevFloor: { epoch: 0, rev: 10, conversationId: "a" },
		});
		const other = { ...ui("b"), rev: 2 };
		const next = reduceSnapshots(state, { type: "snapshot", state: other })!;
		expect(next.state?.conversationId).toBe("b");
	});
});
