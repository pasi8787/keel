import { describe, expect, it, vi } from "vitest";
import {
	abortUniversalConversation,
	emitUniversalDelta,
	guardUniversalSink,
	type TurnAbortHost,
} from "./turn-abort.js";
import type { ActiveUniversalTurn } from "./turn-plan.js";
import { takeQueueAfterInterrupt } from "./turn-plan.js";

describe("turn-abort", () => {
	it("guards turn-scoped callbacks while allowing connection-scoped subagent callbacks", () => {
		const onDelta = vi.fn();
		const onSubagentMessage = vi.fn();
		const guarded = guardUniversalSink(
			{ onDelta, onSubagentMessage, supportsApproval: true } as any,
			() => false,
			() => true,
		);
		expect((guarded as any).supportsApproval).toBe(true);
		(guarded as any).onDelta("x");
		(guarded as any).onSubagentMessage("sub-1", {});
		expect(onDelta).not.toHaveBeenCalled();
		expect(onSubagentMessage).toHaveBeenCalledTimes(1);
	});

	it("aborts active turn once and increments delta sequence", async () => {
		const abortDriver = vi.fn(async () => {});
		const abortController = new AbortController();
		const turn = {
			conv: { id: "c1", messages: [], updatedAt: 0 },
			streamingMessage: { id: "m1" },
			abortController,
			steeringQueue: [{ text: "s" }],
			followUpQueue: [{ text: "f" }],
			driver: { abort: abortDriver },
		} as any;

		const host: TurnAbortHost = {
			activeTurns: new Map([["c1", turn]]),
			conversationAborts: new Map(),
			deltaSeqByConversation: new Map(),
			store: { saveConversation: vi.fn(async () => {}) } as any,
			getCwd: () => "/tmp",
			getCurrentModel: () => "m",
			flushAssistantStretch: vi.fn(),
			denyPendingApprovals: vi.fn(),
			cancelQuestions: vi.fn(),
			finalizeTurn: vi.fn(),
			emitNotice: vi.fn(),
			emitConversations: vi.fn(),
			flushSnapshot: vi.fn(),
			refreshSessions: vi.fn(async () => {}),
			send: vi.fn(),
		};

		emitUniversalDelta(host, turn, { type: "text_delta", delta: "hi" });
		expect(host.send).toHaveBeenCalledWith(expect.objectContaining({ type: "message_delta", seq: 1 }));

		await abortUniversalConversation(host, "c1");
		expect(abortController.signal.aborted).toBe(true);
		expect(turn.steeringQueue).toHaveLength(0);
		expect(turn.followUpQueue).toHaveLength(0);
		expect(abortDriver).toHaveBeenCalledTimes(1);
	});
});

describe("abortUniversalConversation preserveQueue & silent (#1274)", () => {
	it("stashes existing queues and suppresses redundant stop notice when interrupt-resend opts in", async () => {
		const host: TurnAbortHost = {
			activeTurns: new Map(),
			conversationAborts: new Map(),
			deltaSeqByConversation: new Map(),
			store: { saveConversation: vi.fn(async () => {}) } as any,
			getCwd: () => "/tmp",
			getCurrentModel: () => "m",
			flushAssistantStretch: vi.fn(),
			denyPendingApprovals: vi.fn(),
			cancelQuestions: vi.fn(),
			finalizeTurn: vi.fn(),
			emitNotice: vi.fn(),
			emitConversations: vi.fn(),
			flushSnapshot: vi.fn(),
			refreshSessions: vi.fn(async () => {}),
			send: vi.fn(),
		};
		const turn = {
			conv: { id: "c1", messages: [] },
			driver: { abort: vi.fn(async () => {}) },
			abortController: new AbortController(),
			steeringQueue: [{ text: "steered-1" }],
			followUpQueue: [{ text: "follow-1" }],
		} as unknown as ActiveUniversalTurn;
		host.activeTurns.set("c1", turn);
		await abortUniversalConversation(host, "c1", { preserveQueue: true, silent: true });
		expect(host.emitNotice).not.toHaveBeenCalledWith("info", "已停止生成", "Generation stopped");
		expect(takeQueueAfterInterrupt("c1").map((e) => e.text)).toEqual(["steered-1", "follow-1"]);
	});
});
