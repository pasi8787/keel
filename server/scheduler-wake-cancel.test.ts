/**
 * #1295 回归：定时任务绑定运行中的会话，等待空闲期间调度器超时/停机，
 * **还没投出去的唤醒必须跟着撤回**——原会话之后空闲也不能再收到这次消息。
 */
import { describe, expect, it } from "vitest";
import { deliverNoteWhenIdle, type NoteWhenIdleOptions } from "./core/runtime/app/note-when-idle.js";
import { wakeConversation } from "./core/runtime/app/engine-coordination.js";
import { createSchedulerExecutor, type SchedulerWakeEngine, type SchedulerExecutorDeps } from "./scheduler-executor.js";
import type { SchedulerTask } from "./scheduler-tasks.js";

interface Harness {
	conv: { id: string; phase: string; meta: Record<string, unknown> };
	idle: PromiseWithResolvers<void>;
	waiting: PromiseWithResolvers<void>;
	deliveries: () => number;
	headless: () => number;
	run: (signal: AbortSignal, taskId?: string) => Promise<{ ok: boolean; error?: string }>;
}

function makeHarness(opts: { deliverFails?: boolean } = {}): Harness {
	const conv = { id: "conv-1", phase: "running", meta: {} };
	const idle = Promise.withResolvers<void>();
	const waiting = Promise.withResolvers<void>();
	let deliveries = 0;
	let headlessRuns = 0;
	let pending: Promise<unknown> = Promise.resolve();

	const runtime = {
		registry: new Map([[conv.id, conv]]),
		turns: {
			whenIdle: () => {
				waiting.resolve();
				return idle.promise;
			},
		},
		deliverNoteWhenIdle: (conversationId: string, text: string, options?: NoteWhenIdleOptions) =>
			deliverNoteWhenIdle(runtime, conversationId, text, options),
		deliverNote: async () => {
			deliveries += 1;
			if (opts.deliverFails) return { ok: false, state: "missed" as const, error: "原对话已不在运行中" };
			return { ok: true, state: "started" as const };
		},
	};

	const deps = {
		isQuiesced: () => false,
		attach: async () => {
			throw new Error("unused in this path");
		},
		sockets: new Map(),
		runtimes: new Map([["client", runtime]]),
	} as unknown as Parameters<typeof wakeConversation>[0];

	const service = {
		getConversation: (id: string) => (id === conv.id ? conv : undefined),
		chatFromScheduler: async () => {
			headlessRuns += 1;
			return { ok: true, conversationId: "task-conv" };
		},
		wakeConversation: (...args: Parameters<NonNullable<SchedulerWakeEngine["wakeConversation"]>>) => {
			pending = wakeConversation(deps, ...args);
			return pending as Promise<never>;
		},
	};

	const executorDeps = {
		dataDir: "",
		canvas: { runAll: async () => {}, stopAll: () => {} },
		store: () => ({ rebind() {} }),
		engines: () => [{ engine: "pi", service }],
		ensureEngine: () => service,
		notice: () => {},
		publish: () => {},
	} as unknown as SchedulerExecutorDeps;

	const run = createSchedulerExecutor(executorDeps);

	return {
		conv,
		idle,
		waiting,
		deliveries: () => deliveries,
		headless: () => headlessRuns,
		run: (signal, taskId = "task-demo") => {
			const task = {
				id: taskId,
				target: "conversation",
				engine: "pi",
				name: "demo",
				prompt: "ping",
				conversationId: conv.id,
				cwd: "",
			} as unknown as SchedulerTask;
			return run(task, { signal });
		},
	};
}

describe("定时唤醒被取消后不再投递（#1295）", () => {
	it("取消先于投递：原会话随后空闲，投递次数仍为 0，也不另开后台任务", async () => {
		const h = makeHarness();
		const ac = new AbortController();

		const result = h.run(ac.signal);
		await h.waiting.promise;
		ac.abort();
		const receipt = await result;

		expect(receipt.ok).toBe(false);
		expect(receipt.error).toMatch(/未投递|cancel|nothing was delivered/i);

		h.conv.phase = "idle";
		h.idle.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(h.deliveries()).toBe(0);
	});

	it("正常空闲先于超时：原会话只接收 1 次，随后到达的取消不产生第二次", async () => {
		const h = makeHarness();
		const ac = new AbortController();

		const result = h.run(ac.signal);
		await h.waiting.promise;
		h.conv.phase = "idle";
		h.idle.resolve();
		const receipt = await result;

		expect(receipt.ok).toBe(true);
		expect(h.deliveries()).toBe(1);

		ac.abort();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(h.deliveries()).toBe(1);
	});

	it("取消之后的下一个周期照常唤醒（只投新的那一次）", async () => {
		const h = makeHarness();
		const first = new AbortController();

		const firstRun = h.run(first.signal);
		await h.waiting.promise;
		first.abort();
		expect((await firstRun).ok).toBe(false);

		// 原会话空闲下来，新周期带全新信号触发 → 这一次正常投递
		h.conv.phase = "idle";
		h.idle.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));

		const second = new AbortController();
		const secondRun = h.run(second.signal, "task-demo-2");
		const receipt = await secondRun;

		expect(receipt.ok).toBe(true);
		expect(h.deliveries()).toBe(1);
	});

	it("没有取消、只是原对话不可用：仍按失败回执转任务对话，不误报「结果未知」", async () => {
		const h = makeHarness({ deliverFails: true });
		const ac = new AbortController();

		const result = h.run(ac.signal);
		await h.waiting.promise;
		h.conv.phase = "idle";
		h.idle.resolve();
		const receipt = await result;

		// 走到任务对话兜底（headless 成功 → ok），失败原因照实带出，没说成「结果未知」
		expect(h.deliveries()).toBe(1);
		expect(h.headless()).toBe(1);
		expect(receipt.error).toMatch(/已转任务对话|Switched to task conversation/);
		expect(receipt.error).not.toMatch(/结果未知|outcome unknown|未投递|nothing was delivered/i);
	});

	it("空闲与取消同一拍到达：恰好投 1 次或 0 次，绝不超过 1 次", async () => {
		const h = makeHarness();
		const ac = new AbortController();

		const result = h.run(ac.signal);
		await h.waiting.promise;
		ac.abort();
		h.conv.phase = "idle";
		h.idle.resolve();
		const receipt = await result;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(h.deliveries()).toBeLessThanOrEqual(1);
		if (h.deliveries() === 1) expect(receipt.ok).toBe(true);
		else expect(receipt.ok).toBe(false);
	});
});
