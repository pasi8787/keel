import { describe, expect, it, vi } from "vitest";
import { deliverNoteWhenIdle } from "./note-when-idle.js";

function makeRuntime() {
	const whenIdle = vi.fn<() => Promise<void>>();
	const deliverNote = vi.fn(async () => ({ ok: true, state: "started" as const }));
	const runtime = {
		disposed: false,
		registry: { get: (id: string) => (id === conv.id ? conv : undefined) },
		turns: { whenIdle },
		deliverNote,
	};
	const conv = { id: "conv-1", phase: "running" };
	return { runtime, conv, whenIdle, deliverNote };
}

describe("deliverNoteWhenIdle · 取消先于投递（#1295）", () => {
	it("取消后释放等待，且会话随后空闲也一次都不投", async () => {
		const { runtime, conv, whenIdle, deliverNote } = makeRuntime();
		const idle = Promise.withResolvers<void>();
		whenIdle.mockReturnValue(idle.promise);
		const ac = new AbortController();

		const pending = deliverNoteWhenIdle(runtime, conv.id, "ping", { signal: ac.signal });
		ac.abort();
		const receipt = await pending;

		expect(receipt).toMatchObject({ ok: false, cancelled: true });
		expect(deliverNote).not.toHaveBeenCalled();

		// 原会话之后照常空闲：旧请求不能补投
		conv.phase = "idle";
		idle.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(deliverNote).not.toHaveBeenCalled();
	});

	it("进入时信号已中止就当场收口，连空闲都不等", async () => {
		const { runtime, conv, whenIdle, deliverNote } = makeRuntime();
		const ac = new AbortController();
		ac.abort();

		const receipt = await deliverNoteWhenIdle(runtime, conv.id, "ping", { signal: ac.signal });

		expect(receipt).toMatchObject({ ok: false, cancelled: true });
		expect(whenIdle).not.toHaveBeenCalled();
		expect(deliverNote).not.toHaveBeenCalled();
	});

	it("正常空闲先于超时：只投一次，之后收到取消也不再重复", async () => {
		const { runtime, conv, whenIdle, deliverNote } = makeRuntime();
		const idle = Promise.withResolvers<void>();
		whenIdle.mockReturnValue(idle.promise);
		const ac = new AbortController();

		const pending = deliverNoteWhenIdle(runtime, conv.id, "ping", { signal: ac.signal });
		conv.phase = "idle";
		idle.resolve();
		const receipt = await pending;

		expect(receipt.ok).toBe(true);
		expect(deliverNote).toHaveBeenCalledTimes(1);

		ac.abort();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(deliverNote).toHaveBeenCalledTimes(1);
	});

	it("取消与空闲在同一拍到达：要么投 1 次并如实报受理，要么 0 次并报已取消", async () => {
		const { runtime, conv, whenIdle, deliverNote } = makeRuntime();
		const idle = Promise.withResolvers<void>();
		whenIdle.mockReturnValue(idle.promise);
		const ac = new AbortController();

		const pending = deliverNoteWhenIdle(runtime, conv.id, "ping", { signal: ac.signal });
		conv.phase = "idle";
		ac.abort();
		idle.resolve();
		const receipt = await pending;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(deliverNote.mock.calls.length).toBeLessThanOrEqual(1);
		if (deliverNote.mock.calls.length === 1) expect(receipt.ok).toBe(true);
		else expect(receipt).toMatchObject({ ok: false, cancelled: true });
	});

	it("不带信号时行为不变：等空闲后投一次", async () => {
		const { runtime, conv, whenIdle, deliverNote } = makeRuntime();
		const idle = Promise.withResolvers<void>();
		whenIdle.mockReturnValue(idle.promise);

		const pending = deliverNoteWhenIdle(runtime, conv.id, "ping");
		conv.phase = "idle";
		idle.resolve();

		expect((await pending).ok).toBe(true);
		expect(deliverNote).toHaveBeenCalledTimes(1);
	});
});
