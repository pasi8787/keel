import { describe, expect, it } from "vitest";
import { subagentStateFlags } from "./acp-subagent-runtime.js";

describe("subagentStateFlags (#1180)", () => {
	it("distinguishes requires_action from plain running and idle states", () => {
		expect(
			subagentStateFlags({
				sessionId: "s-1",
				parentSessionId: "p-1",
				state: { state: "running" },
			}),
		).toEqual({ streaming: true, state: "running" });

		expect(
			subagentStateFlags({
				sessionId: "s-2",
				parentSessionId: "p-1",
				state: { state: "requires_action" },
			}),
		).toEqual({ streaming: true, state: "running", requiresAction: true });

		expect(
			subagentStateFlags({
				sessionId: "s-3",
				parentSessionId: "p-1",
				state: { state: "idle", stopReason: "end_turn" },
			}),
		).toEqual({ streaming: false, state: "done" });

		expect(
			subagentStateFlags({
				sessionId: "s-4",
				parentSessionId: "p-1",
				state: { state: "idle", stopReason: "cancelled" },
			}),
		).toEqual({ streaming: false, state: "canceled" });
	});
});
