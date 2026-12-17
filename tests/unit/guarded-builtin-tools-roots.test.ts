import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { checkDangerousToolCall } from "../../server/core/runtime/tool-approval.js";
import { createGuardedBuiltinTools } from "../../server/core/runtime/adapters/tools/guarded.js";

vi.mock("../../server/core/runtime/tool-approval.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../server/core/runtime/tool-approval.js")>();
	return { ...actual, checkDangerousToolCall: vi.fn(actual.checkDangerousToolCall) };
});

type Executable = ToolDefinition & {
	execute: (...args: unknown[]) => Promise<unknown>;
};

describe("createGuardedBuiltinTools · getRoots 透传到审批闸", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pi-guarded-roots-"));
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("guard sees the caller's roots plus the implicit tmpdir root", async () => {
		const spy = vi.mocked(checkDangerousToolCall);
		spy.mockClear();
		const extra = join(root, "extra-workspace");
		const tools = createGuardedBuiltinTools({
			cwd: root,
			getLang: () => "en",
			askApproval: vi.fn(async () => ({ decision: "deny" as const })),
			getRoots: () => [extra],
			getRules: () => [],
		});
		const write = tools.find((tool) => tool.name === "write") as Executable;
		expect(write).toBeTruthy();

		await write.execute(
			"call",
			{ path: join(root, "ok.txt"), content: "x" },
			new AbortController().signal,
			undefined,
			{} as never,
		);

		expect(spy).toHaveBeenCalled();
		const last = spy.mock.calls[spy.mock.calls.length - 1]!;
		expect(last[0]).toBe("write");
		const rootsArg = last[3] as string[];
		expect(rootsArg).toContain(extra);
		expect(rootsArg).toContain(tmpdir());
	});

	it("guard sees approval-only roots (allowRoots) alongside workspace roots", async () => {
		const spy = vi.mocked(checkDangerousToolCall);
		spy.mockClear();
		const workspace = join(root, "workspace");
		const allowRoot = join(root, "allow-root");
		const tools = createGuardedBuiltinTools({
			cwd: root,
			getLang: () => "en",
			askApproval: vi.fn(async () => ({ decision: "deny" as const })),
			getRoots: () => [workspace],
			getApprovalExtraRoots: () => [allowRoot],
			getRules: () => [],
		});
		const write = tools.find((tool) => tool.name === "write") as Executable;
		expect(write).toBeTruthy();

		await write.execute(
			"call",
			{ path: join(root, "ok.txt"), content: "x" },
			new AbortController().signal,
			undefined,
			{} as never,
		);

		expect(spy).toHaveBeenCalled();
		const last = spy.mock.calls[spy.mock.calls.length - 1]!;
		expect(last[0]).toBe("write");
		const rootsArg = last[3] as string[];
		expect(rootsArg).toContain(workspace);
		expect(rootsArg).toContain(allowRoot);
		expect(rootsArg).toContain(tmpdir());
	});
});
