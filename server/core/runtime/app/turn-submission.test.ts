import { describe, expect, it, vi } from "vitest";
import { Conversation, ConversationRegistry } from "../kernel/conversation/index.js";
import { TurnSubmission } from "./turn-submission.js";
import { compactionTookExternalInput, takeCompactionExternalInput } from "./session-compaction.js";

function makeHarness(options?: { ensure?: (conv: Conversation) => Promise<unknown>; start?: () => Promise<unknown> }) {
	const registry = new ConversationRegistry<Conversation>();
	const conv = registry.add(
		new Conversation({ clientId: "browser-1", id: "c-1", kind: "user", cwd: "/w", createdAt: Date.now() }),
	);
	registry.activate(conv.id);
	const sent: any[] = [];
	const onTurnError = vi.fn();
	const start = vi.fn(
		options?.start ??
			(async () => {
				return "done";
			}),
	);
	const submission = new TurnSubmission({
		registry,
		sessions: {
			ensure: options?.ensure ?? (async () => ({ session: {} })),
		} as any,
		turns: {
			start,
			whenIdle: async () => {},
			hasActiveTool: () => false,
		} as any,
		publisher: { request: vi.fn() } as any,
		transport: {
			send: (msg: any) => sent.push(msg),
			isClosed: () => false,
		} as any,
		turnInFlight: new Set<string>(),
		isDisposed: () => false,
		pushConversations: vi.fn(),
		createConversation: () => conv,
		flushConversation: vi.fn(),
		onTurnError,
	});
	return { submission, conv, start, sent, onTurnError };
}

describe("提交受理结论（#1270）", () => {
	it("会话打不开（SessionHeldError）时如实返回 ok:false，不再静默当成已完成", async () => {
		const h = makeHarness({
			ensure: async () => {
				throw new Error("SessionHeldError: session file is already held by another client");
			},
		});
		const verdict = await h.submission.submit("起来干活", undefined, h.conv);
		expect(verdict.ok).toBe(false);
		expect(verdict.error).toMatch(/already held by another client/);
		expect(h.onTurnError).toHaveBeenCalledTimes(1);
		expect(h.start).not.toHaveBeenCalled();
	});

	it("起轮被拒（阶段不对）同样返回 ok:false", async () => {
		const h = makeHarness({
			start: async () => {
				throw new Error("conversation c-1 rejected the turn: a turn is already running");
			},
		});
		const verdict = await h.submission.submit("再来一条", undefined, h.conv);
		expect(verdict).toMatchObject({ ok: false });
	});

	it("真正进去的一轮返回 ok:true", async () => {
		const h = makeHarness();
		await expect(h.submission.submit("正常一轮", undefined, h.conv)).resolves.toEqual({ ok: true });
		expect(h.start).toHaveBeenCalledTimes(1);
		expect(h.onTurnError).not.toHaveBeenCalled();
	});

	it("运行态已释放时返回 ok:false（没有把输入送出去）", async () => {
		const h = makeHarness();
		const submission = new TurnSubmission({
			registry: (h.submission as any).options.registry,
			turns: (h.submission as any).options.turns,
			isDisposed: () => true,
		} as any);
		await expect(submission.submit("hi", undefined, h.conv)).resolves.toMatchObject({ ok: false });
	});
});

describe("压缩期排队与排空（#1272）", () => {
	it("压缩中提交：排队并登记「本轮收到过外部输入」，结论仍是受理成功", async () => {
		const h = makeHarness();
		takeCompactionExternalInput(h.conv);
		h.conv.setCompaction({ reason: "manual", startedAt: 1, phase: "running" });

		const verdict = await h.submission.submit("停下，不得继续", undefined, h.conv);

		expect(verdict).toEqual({ ok: true });
		expect(h.start).not.toHaveBeenCalled();
		expect(h.sent.some((m) => m.type === "prompt_queued")).toBe(true);
		expect(compactionTookExternalInput(h.conv)).toBe(true);
	});

	it("排空把压缩期的输入投出去，并返回「确实排空了一条」", async () => {
		const h = makeHarness();
		h.conv.setCompaction({ reason: "manual", startedAt: 1, phase: "running" });
		await h.submission.submit("停下", undefined, h.conv);
		expect(h.start).not.toHaveBeenCalled();

		h.conv.setCompaction(null);
		await expect(h.submission.drainParked(h.conv.id)).resolves.toBe(true);
		expect(h.start).toHaveBeenCalledTimes(1);
		// 队列已空，再排一次为 false（这次没有新输入）
		await expect(h.submission.drainParked(h.conv.id)).resolves.toBe(false);
	});

	it("两个排空点同时进来共用同一个结果：输入只投一次，两次都拿到 true", async () => {
		let releaseTurn: (() => void) | undefined;
		let markStarted: () => void = () => {};
		const started = new Promise<void>((resolve) => (markStarted = resolve));
		const h = makeHarness({
			start: () => {
				markStarted();
				return new Promise<void>((resolve) => {
					releaseTurn = resolve;
				}).then(() => "done");
			},
		});
		h.conv.setCompaction({ reason: "manual", startedAt: 1, phase: "running" });
		await h.submission.submit("停下", undefined, h.conv);
		h.conv.setCompaction(null);

		const first = h.submission.drainParked(h.conv.id);
		const second = h.submission.drainParked(h.conv.id);
		await started;
		releaseTurn?.();
		await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
		expect(h.start).toHaveBeenCalledTimes(1);
	});

	it("用户轮跑得快也不改变结论：排空结果之后读取的记录仍在", async () => {
		const h = makeHarness();
		h.conv.setCompaction({ reason: "manual", startedAt: 1, phase: "running" });
		await h.submission.submit("停下", undefined, h.conv);
		h.conv.setCompaction(null);
		await h.submission.drainParked(h.conv.id);
		expect(takeCompactionExternalInput(h.conv)).toBe(true);
	});
});
