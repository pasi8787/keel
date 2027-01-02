/**
 * Profile 装配的守卫：插件树长什么样是**契约**。
 *
 * 错一位的现实后果：门禁没插却点亮能力位（假开关）、宿主工具行被别的插件抢名字、
 * 宿主自带 transport 时引擎又装了一份（两条传输通道，模型调用分叉）。
 * 这里用假 hooks 直接断言装配结果，不必起真实会话。
 */
import { describe, expect, it } from "vitest";
import { resolveProfile, type PluginDef } from "../../keel-engine/src/index.js";
import { buildKeelPlan } from "../../server/keel-engine/keel-plan.js";
import { createApprovalRuleDecider } from "../../server/approval-rule-decider.js";
import { startKeelEngine } from "../../server/keel-engine/keel-engine.js";
import { buildKeelProfile } from "../../server/keel-engine/keel-profile.js";
import type { HostToolSource } from "../../keel-engine/src/index.js";

const hostToolSource: HostToolSource = {
	plugin: { id: "host-tools", provides: [], apply: () => {} } as unknown as PluginDef,
	sync: () => {},
};

const gate = (id: string) => ({
	plugin: { id, requires: ["tools"], apply: () => {} } as unknown as PluginDef,
	setEnabled: () => {},
	isEnabled: () => false,
});

/** 装配计划级上下文：工具源与审批口可注入，其余槽位全空。 */
function baseCtx(overrides: Record<string, unknown> = {}) {
	return {
		cwd: process.cwd(),
		hostTools: () => [],
		approvals: { decide: () => "allow" as const, cancelAll() {} } as never,
		subagents: { callbacks: () => ({}) } as never,
		leases: { claim: () => null } as never,
		session: () => null,
		host: () => null,
		model: () => null,
		sink: () => null,
		...overrides,
	} as Parameters<typeof buildKeelPlan>[0];
}

const quietRuntime = {
	planMode: false,
	delegateMode: false,
	slots: { soul: () => "", planMode: () => "", delegateMode: () => "" },
};

function build(overrides: Partial<Parameters<typeof buildKeelProfile>[0]> = {}) {
	return buildKeelProfile({
		cwd: "/repo",
		pathGuard: () => true,
		hostTransport: false,
		planGate: null,
		delegateGate: null,
		hostToolSource,
		hooks: {
			onPromoteTools: () => {},
			subagent: { getHost: () => ({}) as never, getModel: () => ({ provider: "x", id: "y" }) },
			decideApproval: () => "allow",
			askUser: async () => ({ answers: {}, cancelled: true }),
		},
		...overrides,
	});
}

const rowIds = (built: ReturnType<typeof build>) =>
	resolveProfile(built.base, built.patches)
		.rows.filter((row) => row.enabled)
		.map((row) => row.id);

describe("keel profile composition", () => {
	it("always includes the seven built-ins plus the driver's row", () => {
		const built = build();
		const ids = rowIds(built);
		expect(ids).toEqual(
			expect.arrayContaining([
				"transport-pi-ai",
				"core-tools",
				"core-prompt-composer",
				"core-compactor",
				"exec-backend",
				"plugin-fs-tools",
				"plugin-shell-tool",
				"plugin-tool-search",
				"plugin-codemode",
				"host-tools",
				"plugin-subagent",
				"plugin-approval",
				"plugin-ask-user",
			]),
		);
		// 行 id 不能重复：重复 = 插件树里两个同 id 行，`host.dump()` 与设置页都会显示错。
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("drops the engine transport when the host brings its own", () => {
		const withHost = rowIds(build({ hostTransport: true }));
		expect(withHost).not.toContain("transport-pi-ai");
		// 宿主自带 transport 时必须由调用方 preProvide，否则启动会报缺服务——这是有意的 fail-fast。
		expect(rowIds(build())).toContain("transport-pi-ai");
	});

	it("skips the approval modal for read-only actions but still gates the rest", async () => {
		// 动作级只读（宿主单源，如 `worktree list`）命中就不弹窗；其余动作照旧走人工审批。
		// `worktree` 整行工具不是只读的（create/switch 会变更），工具级标记判不了，只能按动作。
		const asked: string[] = [];
		const plan = buildKeelPlan(
			baseCtx({
				hostTools: () => [
					{
						name: "worktree",
						description: "d",
						inputSchema: { type: "object" },
						execute: async () => ({ output: "ok" }),
					},
				],
				approvals: {
					decide: (call: { tool: { name: string } }) => {
						asked.push(call.tool.name);
						return "allow" as const;
					},
					cancelAll() {},
				} as never,
				readOnlyCall: (name: string, args: Record<string, unknown>) => name === "worktree" && args.action === "list",
			}),
		);
		const { host } = await startKeelEngine(plan, quietRuntime);
		try {
			const registry = host.get("tools");
			const signal = new AbortController().signal;
			await registry.execute({
				name: "worktree",
				callId: "a1",
				args: { action: "list" },
				sessionId: "s1",
				signal,
			});
			expect(asked).toEqual([]);
			await registry.execute({
				name: "worktree",
				callId: "a2",
				args: { action: "create" },
				sessionId: "s1",
				signal,
			});
			expect(asked).toEqual(["worktree"]);
		} finally {
			await host.dispose();
		}
	});

	it("explicit deny rule beats the read-only skip (predecide runs before shouldGate)", async () => {
		// 不变量是二元的：只读豁免只决定「不弹窗问人」；显式 deny 规则同时命中时 predecide 先判——
		// 调用被规则结论直接拒绝，不发审批请求，工具也不执行（deny 永远赢过只读跳过）。
		const asked: string[] = [];
		const executed: string[] = [];
		const ruleDecider = createApprovalRuleDecider({
			rules: () => [
				{
					id: "test.deny-worktree",
					enabled: true,
					tools: ["worktree"],
					field: "params",
					match: "contains",
					value: "list",
					action: "deny",
					label: "阻断 worktree list",
					reason: "测试规则：worktree list 一律阻断",
					categoryId: "test.deny-worktree",
				},
			],
			cwd: () => "/repo",
		});
		const plan = buildKeelPlan(
			baseCtx({
				hostTools: () => [
					{
						name: "worktree",
						description: "d",
						inputSchema: { type: "object" },
						execute: async () => {
							executed.push("worktree");
							return { output: "ok" };
						},
					},
				],
				approvals: {
					decide: (call: { tool: { name: string } }) => {
						asked.push(call.tool.name);
						return "allow" as const;
					},
					cancelAll() {},
				} as never,
				approvalDecider: (call: { tool: { name: string }; args: Record<string, unknown> }) =>
					ruleDecider({ toolName: call.tool.name, args: call.args }),
				readOnlyCall: (name: string, args: Record<string, unknown>) => name === "worktree" && args.action === "list",
			}),
		);
		const { host } = await startKeelEngine(plan, quietRuntime);
		try {
			const registry = host.get("tools");
			const signal = new AbortController().signal;
			const result = await registry.execute({
				name: "worktree",
				callId: "d1",
				args: { action: "list" },
				sessionId: "s1",
				signal,
			});
			expect(result.isError).toBe(true);
			expect(String((result.content[0] as { text?: string }).text)).toContain("测试规则：worktree list 一律阻断");
			// 拒绝来源是规则结论（而非人工/弹窗）：审批口没被问过，工具也没执行。
			expect(asked).toEqual([]);
			expect(executed).toEqual([]);
		} finally {
			await host.dispose();
		}
	});

	it("installs mode gates only when the host supplies a policy", () => {
		expect(rowIds(build())).not.toContain("plan-gate");
		expect(rowIds(build())).not.toContain("delegate-gate");

		const withGates = rowIds(build({ planGate: gate("plan-gate"), delegateGate: gate("delegate-gate") }));
		expect(withGates).toContain("plan-gate");
		expect(withGates).toContain("delegate-gate");
		// 门禁紧跟工具源：两者都靠 `tools` 服务，顺序只影响调试可读性，但保持稳定。
		const indexOf = (id: string) => withGates.indexOf(id);
		expect(indexOf("host-tools")).toBeLessThan(indexOf("plan-gate"));
		expect(indexOf("plan-gate")).toBeLessThan(indexOf("delegate-gate"));
		expect(indexOf("delegate-gate")).toBeLessThan(indexOf("plugin-subagent"));
	});
});
