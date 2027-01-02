import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClientStateStore } from "../../server/client-state.js";
import { commitSettingsPatch } from "../../server/settings-commit.js";
import { evaluateApprovalRules, type ApprovalRule } from "../../server/core/runtime/approval-rules.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("allowRoots end-to-end: persist then compose into approval roots", () => {
	const outsideRule: ApprovalRule = {
		id: "test.outside",
		enabled: true,
		tools: ["write"],
		field: "path",
		match: "outside_workspace",
		value: "",
		action: "ask",
		label: "Outside workspace write",
	};

	const makeStore = () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-allow-roots-"));
		tempDirs.push(dir);
		return new ClientStateStore(join(dir, "client-state.json"));
	};

	it("persists a saved allowRoots and reads it back normalized", () => {
		const store = makeStore();
		commitSettingsPatch(store, "c1", { allowRoots: ["/data/scratch", "/data/scratch", "  /data/other  "] });
		expect(store.getSettingsSnapshot("c1").allowRoots).toEqual(["/data/scratch", "/data/other"]);
		expect(store.getSettings("c1").allowRoots).toEqual(["/data/scratch", "/data/other"]);
	});

	it("a client without saved settings still reads [] (current behavior)", () => {
		const store = makeStore();
		expect(store.getSettingsSnapshot("fresh").allowRoots).toEqual([]);
		expect(store.getSettings("fresh").allowRoots).toEqual([]);
	});

	it("saved roots extend approval composition: allowed root passes, others still ask", () => {
		const workspace = mkdtempSync(join(tmpdir(), "pi-allow-roots-ws-"));
		tempDirs.push(workspace);
		const store = makeStore();
		commitSettingsPatch(store, "c1", { allowRoots: ["/data/scratch"] });

		const settings = store.getSettingsSnapshot("c1");
		const roots = [...store.getWorkspaceRoots("c1", workspace), ...(settings.allowRoots ?? [])];

		const inside = evaluateApprovalRules(
			[outsideRule],
			"write",
			{ path: join("/data/scratch", "x.txt") },
			workspace,
			roots,
		);
		const outside = evaluateApprovalRules(
			[outsideRule],
			"write",
			{ path: join("/data/other", "x.txt") },
			workspace,
			roots,
		);
		expect(inside.action).toBe("none");
		expect(outside.action).toBe("ask");
	});

	it("without the saved roots the same target still asks", () => {
		const workspace = mkdtempSync(join(tmpdir(), "pi-allow-roots-ws-"));
		tempDirs.push(workspace);
		const store = makeStore();
		commitSettingsPatch(store, "c1", { allowRoots: ["/data/scratch"] });

		const res = evaluateApprovalRules([outsideRule], "write", { path: join("/data/scratch", "x.txt") }, workspace, [
			workspace,
		]);
		expect(res.action).toBe("ask");
	});
});
