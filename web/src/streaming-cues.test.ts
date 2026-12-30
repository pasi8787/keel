import { describe, expect, it } from "vitest";
import { diffStreamingCues } from "./streaming-cues";

describe("diffStreamingCues elsewhere switch-away guard (#1275)", () => {
	it("does not emit a false finished edge when leaving a shared view that session_rows never reported streaming", () => {
		const first = diffStreamingCues(
			null,
			"remote",
			true,
			[{ id: "remote", isStreaming: false }],
			null,
			false,
			new Set(),
		);
		expect(first.nextMap.get("remote")).toBe(true);

		const second = diffStreamingCues(
			first.nextMap,
			"local",
			false,
			[
				{ id: "remote", isStreaming: false },
				{ id: "local", isStreaming: false },
			],
			"remote",
			false,
			new Set(),
		);
		expect(second.finishedConvs).toEqual([]);
	});

	it("still reports finished when session_rows confirms streaming and then stops", () => {
		const first = diffStreamingCues(
			null,
			"remote",
			true,
			[{ id: "remote", isStreaming: true }],
			null,
			false,
			new Set(["remote"]),
		);
		const second = diffStreamingCues(
			first.nextMap,
			"local",
			false,
			[
				{ id: "remote", isStreaming: false },
				{ id: "local", isStreaming: false },
			],
			"remote",
			false,
			new Set(["remote"]),
		);
		expect(second.finishedConvs.map((c) => c.id)).toEqual(["remote"]);
	});
});
