import { describe, expect, it } from "vitest";
import { ACP_SUBAGENT_STALE_MS, AcpSessionSlot, AcpSlotLruTracker } from "./acp-session-slot.js";

describe("AcpSessionSlot (#1180)", () => {
	it("distinguishes live vs stale running/requires_action subagents", () => {
		const slot = new AcpSessionSlot();
		slot.beginOpen("fresh");
		slot.opened("parent-1");
		const t0 = 1_000_000;
		slot.noteChild("s-live", { sessionId: "s-live", parentSessionId: "parent-1", state: { state: "running" } }, t0);
		slot.noteChild(
			"s-action",
			{ sessionId: "s-action", parentSessionId: "parent-1", state: { state: "requires_action" } },
			t0 - ACP_SUBAGENT_STALE_MS - 1,
		);
		slot.noteChild(
			"s-done",
			{ sessionId: "s-done", parentSessionId: "parent-1", state: { state: "idle", stopReason: "end_turn" } },
			t0 - ACP_SUBAGENT_STALE_MS - 1,
		);

		expect(slot.liveChildSessions(t0)).toEqual(["s-live"]);
		expect(slot.staleChildSessions(t0)).toEqual(["s-action"]);
	});

	it("AcpSlotLruTracker evicts oldest idle slots beyond cap", () => {
		const lru = new AcpSlotLruTracker(2);
		lru.touch("s1", 10);
		lru.touch("s2", 20);
		lru.touch("s3", 30);
		lru.touch("s1", 40); // s1 refreshed -> order: s2, s3, s1
		const busy = new Set(["s2"]);
		// idle order: s3, s1 -> within cap 2, nothing evicted; add s4 -> s3 evicted
		lru.touch("s4", 50);
		expect(lru.pickEvictable((k) => !busy.has(k))).toEqual(["s3"]);
	});
});
