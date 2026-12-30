import { describe, expect, it } from "vitest";
import type { ServerMessage, UiMessage, UiState } from "../../types";
import { FrameCoalescer, mergeSnapshotDeltas } from "./frame-coalesce";

function delta(
	rev: number,
	baseRev: number,
	appended: UiMessage[] = [],
): Extract<ServerMessage, { type: "snapshot_delta" }> {
	return {
		type: "snapshot_delta",
		conversationId: "c1",
		rev,
		baseRev,
		appended,
		state: { conversationId: "c1", rev } as UiState,
	};
}

function msg(id: string): UiMessage {
	return { id, role: "user", content: [{ type: "text", text: id }] };
}

describe("mergeSnapshotDeltas", () => {
	it("首尾相接的两帧并成一帧：baseRev 取前者、state 取后者、appended 顺序拼接", () => {
		const merged = mergeSnapshotDeltas(delta(11, 10, [msg("a")]), delta(12, 11, [msg("b")]))!;
		expect(merged.baseRev).toBe(10);
		expect(merged.rev).toBe(12);
		expect(merged.appended.map((m: UiMessage) => m.id)).toEqual(["a", "b"]);
		expect(merged.state.rev).toBe(12);
	});

	it("rev 断链 / 换对话 / cacheOnly 不同都不合并", () => {
		expect(mergeSnapshotDeltas(delta(11, 10), delta(13, 12))).toBeNull();
		expect(mergeSnapshotDeltas(delta(11, 10), { ...delta(12, 11), conversationId: "c2" })).toBeNull();
		expect(mergeSnapshotDeltas(delta(11, 10), { ...delta(12, 11), cacheOnly: true })).toBeNull();
	});
});

describe("FrameCoalescer", () => {
	function setup() {
		const delivered: ServerMessage[] = [];
		const schedule = (run: () => void) => {
			runs.push(run);
			return () => {
				const i = runs.indexOf(run);
				if (i >= 0) runs.splice(i, 1);
			};
		};
		const runs: Array<() => void> = [];
		const coalescer = new FrameCoalescer({ deliver: (m) => delivered.push(m), schedule });
		return { coalescer, delivered, runs };
	}

	it("一串连续增量帧只落地一帧，回落的是合并结果", () => {
		const { coalescer, delivered, runs } = setup();
		coalescer.push(delta(11, 10, [msg("a")]));
		coalescer.push(delta(12, 11, [msg("b")]));
		coalescer.push(delta(13, 12, [msg("c")]));
		expect(delivered).toHaveLength(0);
		expect(runs).toHaveLength(1);
		runs[0]!();
		expect(delivered).toHaveLength(1);
		const frame = delivered[0] as Extract<ServerMessage, { type: "snapshot_delta" }>;
		expect(frame.baseRev).toBe(10);
		expect(frame.rev).toBe(13);
		expect(frame.appended.map((m: UiMessage) => m.id)).toEqual(["a", "b", "c"]);
	});

	it("别的类型的帧先冲掉挂起的增量帧，保证先后顺序不乱", () => {
		const { coalescer, delivered } = setup();
		coalescer.push(delta(11, 10, [msg("a")]));
		coalescer.push({ type: "heartbeat" } as ServerMessage);
		expect(delivered.map((m) => m.type)).toEqual(["snapshot_delta", "heartbeat"]);
	});

	it("断链的增量帧各自落地，不偷偷丢一帧", () => {
		const { coalescer, delivered, runs } = setup();
		coalescer.push(delta(11, 10, [msg("a")]));
		coalescer.push(delta(13, 12, [msg("c")]));
		expect(delivered.map((m) => (m as Extract<ServerMessage, { type: "snapshot_delta" }>).rev)).toEqual([11]);
		coalescer.flush();
		expect(delivered.map((m) => (m as Extract<ServerMessage, { type: "snapshot_delta" }>).rev)).toEqual([11, 13]);
		expect(runs).toHaveLength(0);
	});

	it("没有挂起帧时 flush 不会再落地一次", () => {
		const { coalescer, delivered } = setup();
		coalescer.push(delta(11, 10));
		coalescer.flush();
		coalescer.flush();
		expect(delivered).toHaveLength(1);
	});
});
