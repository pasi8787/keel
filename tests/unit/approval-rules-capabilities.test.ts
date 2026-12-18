/**
 * 审批按「能力 × 资源」匹配的守卫（设计稿步骤 3 的最后一块）。
 *
 * 三件事必须同时成立，否则规则库对 keel 就是死数据：
 * 1. 规则可带 `capabilities`，只作用于声明了该能力的调用（拿不到能力就不命中，保留名字匹配语义）；
 * 2. deny 优先于 allow（整表语义）；
 * 3. 引擎拿到 allow/deny 就不再弹窗，`ask`/未命中照常人工审批。
 */
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateApprovalRules, type ApprovalRule } from "../../server/core/runtime/approval-rules.js";
import { createApprovalRuleDecider } from "../../server/approval-rule-decider.js";
import {
	PluginHost,
	createApprovalPlugin,
	createFsToolsPlugin,
	createLocalBackendPlugin,
	createToolRegistryPlugin,
} from "../../keel-engine/src/index.js";
import { makeTestTmpDir } from "../helpers/tmp.js";

const rule = (overrides: Partial<ApprovalRule>): ApprovalRule => ({
	id: "r1",
	enabled: true,
	tools: [],
	field: "path",
	match: "contains",
	value: "",
	action: "ask",
	label: "rule",
	...overrides,
});

describe("approval rules by capability", () => {
	it("matches a capability rule only when the call declares that capability", () => {
		const rules = [
			rule({ id: "allow-write", tools: [], capabilities: ["fs:write"], action: "allow", value: "/repo/" }),
		];
		const allowed = evaluateApprovalRules(
			rules,
			"mcp__fs__put",
			{ path: "/repo/a.txt" },
			"/repo",
			["/repo"],
			["fs:write"],
		);
		expect(allowed.action).toBe("allow");

		// 同一条规则，调用方没声明能力 → 不命中（pi 侧语义不变）。
		expect(evaluateApprovalRules(rules, "mcp__fs__put", { path: "/repo/a.txt" }, "/repo", ["/repo"]).action).toBe(
			"none",
		);
		// 能力不交集 → 不命中。
		expect(
			evaluateApprovalRules(rules, "mcp__fs__put", { path: "/repo/a.txt" }, "/repo", ["/repo"], ["fs:read"]).action,
		).toBe("none");
	});

	it("keeps deny ahead of allow on the same table (deny wins regardless of order)", () => {
		// 表本身是首条命中；`createApprovalRuleDecider` 补一道 deny 复核，让顺序不影响安全结论。
		const decide = createApprovalRuleDecider({
			rules: () => [
				rule({ id: "allow-all-writes", tools: [], capabilities: ["fs:write"], action: "allow", value: "" }),
				rule({ id: "deny-secrets", tools: [], capabilities: ["fs:write"], action: "deny", value: ".env" }),
			],
			cwd: () => "/repo",
			workspaceRoots: () => ["/repo"],
		});
		expect(decide({ toolName: "write", args: { path: "/repo/.env" }, capabilities: ["fs:write"] })).toMatchObject({
			action: "deny",
		});
	});

	it("turns rule verdicts into decider output and leaves ask / none to the human path", () => {
		const decide = createApprovalRuleDecider({
			rules: () => [
				rule({ id: "deny-env", tools: [], capabilities: ["fs:write"], action: "deny", value: ".env" }),
				rule({ id: "allow-repo", tools: [], capabilities: ["fs:write"], action: "allow", value: "/repo/" }),
			],
			cwd: () => "/repo",
			workspaceRoots: () => ["/repo"],
		});
		expect(decide({ toolName: "write", args: { path: "/repo/.env" }, capabilities: ["fs:write"] })).toMatchObject({
			action: "deny",
		});
		expect(decide({ toolName: "write", args: { path: "/repo/a.txt" }, capabilities: ["fs:write"] })).toMatchObject({
			action: "allow",
		});
		// 没有规则命中 / 没有能力信息 → 交给人工审批。
		expect(decide({ toolName: "write", args: { path: "/repo/a.txt" } })).toBeNull();
		expect(
			createApprovalRuleDecider({ rules: () => [], cwd: () => "/repo" })({ toolName: "write", args: {} }),
		).toBeNull();
	});

	it("treats the implicit /tmp root and user allowRoots as inside-workspace for rule matching", () => {
		// `outside_workspace` 规则的根 = 隐式 /tmp + 工作区根 + 用户自存 allowRoots（与 pi 侧同一装配序）：
		// 前两者是产品默认，第三者只进审批求值、不扩任何工具层边界。
		const denyEscapes = rule({
			id: "deny-escapes",
			tools: [],
			capabilities: ["fs:write"],
			field: "path",
			match: "outside_workspace",
			action: "deny",
			value: "",
		});
		const decide = createApprovalRuleDecider({
			rules: () => [denyEscapes],
			cwd: () => "/repo",
			approvalExtraRoots: () => ["/data/scratch"],
		});
		// 隐式 /tmp 根：临时目录里的写入不算「区外」，区外规则不命中（交给人工，而不是误杀）。
		expect(
			decide({ toolName: "write", args: { path: join(tmpdir(), "keel-probe.txt") }, capabilities: ["fs:write"] }),
		).toBeNull();
		// 用户自存 allowRoots 同样进求值根。
		expect(decide({ toolName: "write", args: { path: "/data/scratch/a.txt" }, capabilities: ["fs:write"] })).toBeNull();
		// 真区外仍然 deny：deny 优先语义不变。
		expect(decide({ toolName: "write", args: { path: "/etc/keel-probe" }, capabilities: ["fs:write"] })).toMatchObject({
			action: "deny",
		});
	});

	it("short-circuits the engine approval middleware", async () => {
		const asked: string[] = [];
		// 允许的那一次会真的写盘：工作区用临时目录，否则探针文件会落在仓库根（`repo-hygiene` 直接红）。
		const cwd = await makeTestTmpDir("approval-rules");
		const host = new PluginHost([
			createToolRegistryPlugin(),
			createLocalBackendPlugin(cwd, { pathGuard: () => true }),
			createFsToolsPlugin(),
			createApprovalPlugin({
				predecide: (call) => {
					if (call.tool.name === "write" && String(call.args.path ?? "").endsWith(".env")) {
						return { action: "deny", reason: "规则：禁止写 .env" };
					}
					if (call.tool.name === "write") return { action: "allow" };
					return null;
				},
				decide: (call) => {
					asked.push(call.tool.name);
					return "allow";
				},
			}),
		]);
		await host.start();
		try {
			const registry = host.get("tools");
			const signal = new AbortController().signal;
			const denied = await registry.execute({
				name: "write",
				callId: "c1",
				args: { path: ".env", content: "SECRET=1" },
				sessionId: "s1",
				signal,
			});
			expect(denied.isError).toBe(true);
			expect(String((denied.content[0] as { text?: string }).text)).toContain("禁止写 .env");

			const allowed = await registry.execute({
				name: "write",
				callId: "c2",
				args: { path: ".approval-probe", content: "x" },
				sessionId: "s1",
				signal,
			});
			expect(allowed.isError).toBeFalsy();
			// 两次都没有弹窗：规则直接给了结论。
			expect(asked).toEqual([]);
		} finally {
			await host.dispose();
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
