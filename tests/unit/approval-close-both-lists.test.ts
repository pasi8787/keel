import { describe, expect, it, vi } from "vitest";
import { sendClientMessage, type SendMessageDeps } from "../../web/src/state/chat/actions/send";
import { dispatchFrame } from "../../web/src/state/chat/frames/index.js";
import type { FrameContext } from "../../web/src/state/chat/frames/types.js";
import { makeTerminalBridge } from "../../web/src/terminal-bridge";
import { reducer } from "../../web/src/state/chat/reducer";
import type { NavigationOps } from "../../web/src/state/chat/navigation-ops/ops";
import type { Action, ChatState } from "../../web/src/state/chat/types";
import type { ClientMessage, ServerMessage, UiToolApproval } from "../../web/src/types";

const approval = (id: string, extra: Partial<UiToolApproval> = {}): UiToolApproval => ({
	id,
	toolCallId: `call-${id}`,
	toolName: "bash",
	params: { command: "echo hi" },
	...extra,
});

function baseState(): ChatState {
	return {
		state: null,
		approval: null,
		approvals: [],
		globalApprovals: [],
		globalQuestions: [],
		conversations: [],
		sessions: [],
	} as unknown as ChatState;
}

function wired(initial: ChatState) {
	const chatRef = { current: { chat: initial } };
	const dispatch = (action: Action) => {
		chatRef.current = { chat: reducer(chatRef.current.chat, action) };
	};
	return { chatRef, dispatch };
}

function sendHarness(initial: ChatState) {
	const { chatRef, dispatch } = wired(initial);
	const send = vi.fn();
	const deps = {
		wsRef: { current: { readyState: 1, send } as unknown as WebSocket },
		chatApi: chatRef,
		pendingCwdRef: { current: null },
		pendingNewChatPromoteRef: { current: null },
		answeredQuestionsRef: { current: new Set<string>() },
		questionSourceRef: { current: "live" },
		ops: {} as unknown as NavigationOps,
		dispatch,
	} as unknown as SendMessageDeps;
	return { deps, chatRef, send };
}

function stubCtx(chatRef: { current: { chat: ChatState } }, dispatch: (action: Action) => void): FrameContext {
	const noop = vi.fn();
	const ref = (value: unknown) => ({ current: value });
	return {
		ws: { send: noop } as unknown as WebSocket,
		wsRef: ref(null) as never,
		bridgeRef: ref(makeTerminalBridge()) as never,
		chatApi: chatRef as never,
		dispatch: dispatch as never,
		send: vi.fn(() => true),
		t: ((key: string) => key) as never,
		noticeId: ref(0) as never,
		pendingCwdRef: ref(null) as never,
		pendingNewChatPromoteRef: ref(null) as never,
		answeredQuestionsRef: ref(new Set<string>()) as never,
		questionSourceRef: ref("live") as never,
		serverRunIdRef: ref(null) as never,
		retryRef: ref(0) as never,
		lastDeltaSeqRef: ref(new Map<string, number>()) as never,
		requestState: noop,
		scheduleResync: noop,
		noteDeltaSeq: noop,
		syncPendingQuestion: noop,
		reconnect: noop,
		handshakeLatencyMs: () => null,
		syncActiveId: () => undefined,
		setSyncActiveId: noop,
		setLastReactActiveId: noop,
		currentActiveId: () => undefined,
	};
}

describe("tool_approval_response closes both approval lists", () => {
	it("global+owner response removes the id from chat.approvals and chat.globalApprovals", () => {
		const initial = baseState();
		initial.approvals = [approval("appr-1")];
		initial.globalApprovals = [approval("appr-1", { owner: "bot-a", global: true })];
		const { deps, chatRef } = sendHarness(initial);
		sendClientMessage(deps, {
			type: "tool_approval_response",
			id: "appr-1",
			global: true,
			owner: "bot-a",
			decision: "approve",
		} as ClientMessage);
		expect(chatRef.current.chat.approvals).toEqual([]);
		expect(chatRef.current.chat.globalApprovals).toEqual([]);
	});

	it("plain response also removes an owner-stamped global twin", () => {
		// The shared-viewer bug: the local snapshot copy is unstamped while the relay copy is
		// stamped; the answer sent from the unstamped entry carries no flags at all.
		const initial = baseState();
		initial.approvals = [approval("appr-1")];
		initial.globalApprovals = [approval("appr-1", { owner: "bot-a", global: true })];
		const { deps, chatRef } = sendHarness(initial);
		sendClientMessage(deps, {
			type: "tool_approval_response",
			id: "appr-1",
			decision: "approve",
		} as ClientMessage);
		expect(chatRef.current.chat.approvals).toEqual([]);
		expect(chatRef.current.chat.globalApprovals).toEqual([]);
	});

	it("local-only entry is removed by a plain response", () => {
		const initial = baseState();
		initial.approvals = [approval("appr-1")];
		const { deps, chatRef } = sendHarness(initial);
		sendClientMessage(deps, {
			type: "tool_approval_response",
			id: "appr-1",
			decision: "deny",
			reason: "no",
		} as ClientMessage);
		expect(chatRef.current.chat.approvals).toEqual([]);
		expect(chatRef.current.chat.globalApprovals).toEqual([]);
		expect(chatRef.current.chat.globalApprovals).toBe(initial.globalApprovals);
	});

	it("global-only stamped entry is removed by a plain response", () => {
		const initial = baseState();
		initial.globalApprovals = [approval("appr-1", { owner: "bot-a", global: true })];
		const { deps, chatRef } = sendHarness(initial);
		sendClientMessage(deps, {
			type: "tool_approval_response",
			id: "appr-1",
			decision: "approve",
		} as ClientMessage);
		expect(chatRef.current.chat.approvals).toEqual([]);
		expect(chatRef.current.chat.globalApprovals).toEqual([]);
	});

	it("sibling pending approvals survive the resolve", () => {
		const initial = baseState();
		initial.approvals = [approval("a"), approval("b")];
		initial.globalApprovals = [
			approval("a", { owner: "bot-a", global: true }),
			approval("b", { owner: "bot-b", global: true }),
		];
		const { deps, chatRef } = sendHarness(initial);
		sendClientMessage(deps, {
			type: "tool_approval_response",
			id: "a",
			decision: "approve",
		} as ClientMessage);
		expect(chatRef.current.chat.approvals).toEqual([approval("b")]);
		expect(chatRef.current.chat.globalApprovals).toEqual([approval("b", { owner: "bot-b", global: true })]);
	});
});

describe("tool_approval_resolved closes both approval lists", () => {
	it("global resolved frame removes the id from both lists", () => {
		const initial = baseState();
		initial.approvals = [approval("appr-1")];
		initial.globalApprovals = [approval("appr-1", { owner: "bot-a", global: true })];
		const { chatRef, dispatch } = wired(initial);
		dispatchFrame(stubCtx(chatRef, dispatch), {
			type: "tool_approval_resolved",
			id: "appr-1",
			global: true,
			owner: "bot-a",
		} as ServerMessage);
		expect(chatRef.current.chat.approvals).toEqual([]);
		expect(chatRef.current.chat.globalApprovals).toEqual([]);
	});

	it("plain resolved frame also removes an owner-stamped global twin", () => {
		const initial = baseState();
		initial.approvals = [approval("appr-1")];
		initial.globalApprovals = [approval("appr-1", { owner: "bot-a", global: true })];
		const { chatRef, dispatch } = wired(initial);
		dispatchFrame(stubCtx(chatRef, dispatch), {
			type: "tool_approval_resolved",
			id: "appr-1",
		} as ServerMessage);
		expect(chatRef.current.chat.approvals).toEqual([]);
		expect(chatRef.current.chat.globalApprovals).toEqual([]);
	});

	it("resolved frame for a global-only stamped entry clears chat.globalApprovals", () => {
		const initial = baseState();
		initial.globalApprovals = [approval("appr-1", { owner: "bot-a", global: true })];
		const { chatRef, dispatch } = wired(initial);
		dispatchFrame(stubCtx(chatRef, dispatch), {
			type: "tool_approval_resolved",
			id: "appr-1",
			global: true,
			owner: "bot-a",
		} as ServerMessage);
		expect(chatRef.current.chat.approvals).toEqual([]);
		expect(chatRef.current.chat.globalApprovals).toEqual([]);
	});
});
