import { describe, expect, it } from "vitest";
import { ACP_SUBAGENT_STALE_MS, AcpSessionSlot } from "./acp-session-slot.js";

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
});
