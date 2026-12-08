/**
 * 守卫：`outside_workspace` 审批边界必须跟随**对话自身的工作区 cwd**（`conv.meta.cwd`），
 * 而不是客户端级 cwd（`deps.cwd`）。
 *
 * 复现（bug）：客户端 cwd = dirA，会话 cwd = dirB。写入 dirB 内的目标时，旧实现拿
 * dirA 判定 `outside_workspace`，弹出一个本不该有的审批（spurious ask）。修复后
 * （engine-sessions.ts 用 `resolveWorkspaceSessionDir(stateStore.dataDir, conv.meta.cwd)`
 * 计算会话 cwd），dirB 内的写入不再问审批，dirB 外的写入仍然问审批。
 *
 * 断言吸收自已删除的 tmp-cwd-approval-repro.test.ts（规则存在性、参数键优先级、
 * 两个方向的判定），并在真实 `createEngineSessionRegistry` 的守卫链路上端到端验证。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createEngineSessionRegistry } from "../../packages/keel/src/app/engine-sessions.js";
import { PluginToolsBinder } from "../../packages/keel/src/app/plugin-tools-binder.js";
import { DEFAULT_APPROVAL_RULES, ApprovalRule, extractTargetPath } from "../../packages/keel/src/approval-rules.js";

const dirs: string[] = [];
const tmp = (prefix: string): string => {
	const d = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(d);
	return d;
};

afterAll(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("outside_workspace 审批规则（存在性 sanity）", () => {
	it("内置规则存在，覆盖 write/edit/patch，命中参数键 field=path，action=ask", () => {
		const rule = DEFAULT_APPROVAL_RULES.find((r: ApprovalRule) => r.id === "builtin.file.outside-workspace");
		expect(rule).toBeDefined();
		expect(rule!.match).toBe("outside_workspace");
		expect(rule!.field).toBe("path");
		expect(rule!.action).toBe("ask");
		expect(rule!.tools).toEqual(["write", "edit", "patch"]);
	});

	it("extractTargetPath 按 path → file_path → file 的优先级取参数", () => {
		expect(extractTargetPath({ path: "/a/b.txt" })).toBe("/a/b.txt");
		expect(extractTargetPath({ path: "/a/b.txt", file_path: "/x.txt" })).toBe("/a/b.txt");
		expect(extractTargetPath({ file_path: "/x.txt", file: "/y.txt" })).toBe("/x.txt");
		expect(extractTargetPath({ file: "/y.txt" })).toBe("/y.txt");
	});
});

/**
 * 构造带守卫的工具覆盖规格：mock 依赖与 core-schedule-tool-registration.test.ts 同构，
 * 只多把 client 级 cwd、stateStore.dataDir 和审批 waiter 的 mock 拆开。
 */
function buildRegistry(clientCwd: string, dataDir: string, approvalRequest: ReturnType<typeof vi.fn>) {
	return createEngineSessionRegistry({
		agentDir: tmp("keel-agent-"),
		cwd: clientCwd, // 客户端级 cwd —— bug：旧实现把会话工具的审批边界也钉在这里
		clientId: "c1",
		stateStore: {
			dataDir,
			getSettingsSnapshot: () => ({ toolApprovalEnabled: true, toolLazyLoading: false, toolOnDemandTools: [] }),
			subscribeSettings: () => () => {},
		} as any,
		chatModes: { planModeOf: () => false, delegateModeOf: () => false } as any,
		presets: { agentPresetOf: () => undefined, permissionOf: () => undefined } as any,
		bashKills: {} as any,
		askWaiter: {} as any,
		approvalWaiter: { request: approvalRequest } as any,
		transport: { send: vi.fn() } as any,
		pluginTools: new PluginToolsBinder(() => undefined),
		pluginToolFilter: () => ({ tools: [] }) as any,
		langOf: () => "zh",
		getRuntime: () => ({ roots: [], publisher: { request: vi.fn() }, registry: { list: () => [] } }) as any,
		getFaces: () => ({}) as any,
	} as any);
}

function writeToolOf(r: unknown, conv: unknown): any {
	const specs: Array<{ name?: string; fallback: () => any }> = (r as any).options.toolOverridesFor(conv);
	const spec = specs.find((s) => s.name === "write");
	expect(spec).toBeDefined();
	return spec!.fallback();
}

describe("outside_workspace 审批边界跟随对话 cwd（registry 守卫链路）", () => {
	it("会话 cwd 与客户端 cwd 不同时：会话 cwd 内写入不弹审批，会话 cwd 外写入弹审批", async () => {
		const clientCwd = tmp("keel-cwd-A-");
		const convCwd = tmp("keel-cwd-B-");
		const dataDir = tmp("keel-data-");
		const approvalRequest = vi.fn((_req: Record<string, unknown>) => Promise.resolve({ decision: "approve" as const }));
		const r = buildRegistry(clientCwd, dataDir, approvalRequest);
		const conv = { id: "u1", meta: { kind: "user", cwd: convCwd, clientId: "c1" } };
		const tool = writeToolOf(r, conv);

		// 方向 1：目标在会话 cwd（dirB）内 —— 不算越界，不应弹审批。
		// HEAD 上旧实现拿客户端 cwd（dirA）判定，这里会 spurious ask → 断言失败（RED）。
		const insideTarget = join(convCwd, "sub", "inside.txt");
		const inside = await tool.execute("t1", { path: insideTarget, content: "x" }, undefined, undefined, undefined);
		expect(approvalRequest).not.toHaveBeenCalled();
		expect(inside.content[0].text).toContain("Successfully wrote");

		// 方向 2：目标在会话 cwd（dirB）外 —— 仍是越界，必须弹审批并带回会话身份。
		const outsideTarget = join(tmp("keel-cwd-C-"), "outside.txt");
		await tool.execute("t2", { path: outsideTarget, content: "x" }, undefined, undefined, undefined);
		expect(approvalRequest).toHaveBeenCalledTimes(1);
		const req = approvalRequest.mock.calls[0][0];
		expect(req.toolName).toBe("write");
		expect(req.conversationId).toBe("u1");
		expect((req.params as { path: string }).path).toBe(outsideTarget);
	});
});
