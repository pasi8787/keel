/**
 * 跨引擎一致性验收 · 维度 4（审批**端到端**）：规则在真实 keel 会话里到底拦不拦。
 *
 * 为什么还要这一层：`engine-conformance.test.ts` 只证明判据函数是对的（能力推导只读、deny 压过 allow）。
 * 但"规则命中后是否真的跳过弹窗""只读工具是否真的不问人"是**接线**问题——接线断了，函数全绿、
 * 用户在界面上仍被弹窗轰炸，或者相反：被静默放行。
 *
 * 三条断言：
 * 1. deny 规则 → 工具调用失败且**不弹窗**；
 * 2. allow 规则 → 工具真的执行且不弹窗；
 * 3. 没有规则 → 弹窗（并可按拒绝），只读工具永不弹窗。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { PiAiTransport } from "../../keel-engine/src/index.js";
import { KeelAgentDriver, type KeelExternalTool, type KeelRuntimeSettings } from "../../server/keel-engine/index.js";
import { hostReadOnlyCall } from "../../server/readonly-bridge.js";
import { hostPlanModePolicy, type HostPlanModePolicy } from "../../server/plan-mode-bridge.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import type { ApprovalRule } from "../../server/core/runtime/approval-rules.js";

let workspace = "";

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "engine-conformance-approval-"));
});
afterEach(() => {
	rmSync(workspace, { recursive: true, force: true });
});

function fauxTransport() {
	const faux = fauxProvider({ provider: "faux-appr", models: [{ id: "m1", name: "Faux Approval" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	return { faux, transport: new PiAiTransport({ models }) };
}

const rule = (action: "allow" | "deny", capabilities: string[], extra: Partial<ApprovalRule> = {}): ApprovalRule => ({
	id: `${action}-${capabilities.join("+")}`,
	enabled: true,
	tools: [],
	field: "command",
	match: "regex",
	value: ".*",
	label: action,
	action,
	capabilities: [...capabilities],
	...extra,
});

/** 跑一轮，收集：是否弹窗、工具结果、写盘结果。 */
async function runTurn(options: {
	rules: ApprovalRule[];
	toolCall: { name: string; args: Record<string, unknown>; id: string };
	answer?: "approve" | "deny";
	externalTools?: readonly KeelExternalTool[];
	getSettings?: () => KeelRuntimeSettings;
	planModePolicy?: HostPlanModePolicy;
	planMode?: boolean;
}) {
	const { faux, transport } = fauxTransport();
	faux.setResponses([
		fauxAssistantMessage(
			[fauxToolCall(options.toolCall.name, options.toolCall.args as never, { id: options.toolCall.id })],
			{
				stopReason: "toolUse",
			},
		),
		fauxAssistantMessage("done"),
	]);
	const driver = new KeelAgentDriver(workspace, {
		dataDir: workspace,
		transport,
		// 与生产同一接线：动作级只读判定走宿主单源，信任名单由驱动从设置快照注入。
		readOnlyCall: hostReadOnlyCall,
		...(options.planModePolicy ? { planModePolicy: options.planModePolicy } : {}),
		...(options.externalTools?.length ? { getExternalTools: () => options.externalTools! } : {}),
		...(options.getSettings ? { getSettings: options.getSettings } : {}),
		approvalDecider: (call) => {
			const rules = options.rules;
			if (rules.length === 0) return null;
			// 用宿主同一个适配器的语义：能力命中 + deny 优先。
			const caps: readonly string[] = call.tool.capabilities ?? [];
			const hit = rules.filter((r) => (r.capabilities ?? []).some((c) => caps.includes(c)));
			const deny = hit.find((r) => r.action === "deny");
			if (deny) return { action: "deny", reason: deny.reason ?? "denied by rule" };
			const allow = hit.find((r) => r.action === "allow");
			return allow ? { action: "allow" } : null;
		},
	});
	await driver.setModel("faux-appr/m1");
	if (options.planMode) driver.setPlanMode(true);

	let prompts = 0;
	const ends: Record<string, { output?: string; error?: string }> = {};
	const sink: AgentEventSink = {
		supportsApproval: true,
		onApprovalRequest: (requestId) => {
			prompts += 1;
			void driver.respondApproval(requestId, options.answer ?? "approve");
		},
		onTextDelta: () => {},
		onThinkingDelta: () => {},
		onToolStart: () => {},
		onToolEnd: (callId, res) => {
			ends[callId] = res;
		},
		onTurnComplete: () => {},
		onError: (error) => {
			ends.__error = { error: String(error) };
		},
	};
	await driver.sendPrompt("go", undefined, sink);
	await driver.dispose();
	return { prompts, ends };
}

describe("engine conformance · approval end to end", () => {
	it("deny rule blocks the tool and skips the popup entirely", async () => {
		const { prompts, ends } = await runTurn({
			rules: [rule("deny", ["fs:write"], { reason: "no writes in prod" })],
			toolCall: { name: "write", args: { path: "blocked.txt", content: "x" }, id: "w1" },
		});
		expect(prompts).toBe(0);
		expect(ends.w1?.error).toContain("denied");
		expect(ends.w1?.error).toContain("no writes in prod");
		// 真的没写盘：拒绝不是"回执说拒了，文件照样存在"。
		expect(() => readFileSync(join(workspace, "blocked.txt"), "utf8")).toThrow();
	});

	it("allow rule runs the tool without asking", async () => {
		const { prompts, ends } = await runTurn({
			rules: [rule("allow", ["fs:write"])],
			toolCall: { name: "write", args: { path: "allowed.txt", content: "ok" }, id: "w2" },
		});
		expect(prompts).toBe(0);
		expect(ends.w2?.error).toBeUndefined();
		expect(readFileSync(join(workspace, "allowed.txt"), "utf8")).toBe("ok");
	});

	it("asks the user when no rule matches", async () => {
		const { prompts } = await runTurn({
			rules: [],
			toolCall: { name: "write", args: { path: "asked.txt", content: "y" }, id: "w3" },
			answer: "approve",
		});
		expect(prompts).toBe(1);
		expect(readFileSync(join(workspace, "asked.txt"), "utf8")).toBe("y");
	});

	it("never asks for a read-only tool (capability-derived, not name-derived)", async () => {
		const { prompts } = await runTurn({
			rules: [],
			toolCall: { name: "ls", args: {}, id: "l1" },
			answer: "deny",
		});
		// 只读工具连弹窗都不该有：判据来自 `isReadOnlyTool()`（能力），不是工具名白名单。
		expect(prompts).toBe(0);
	});

	it("trusts a readOnlyHint plugin tool only via the settings snapshot list", async () => {
		// 自报 readOnlyHint 的插件工具在引擎层不是只读（能力判定）；跳不跳弹窗取决于
		// 设置快照里的信任名单——这正是 keel 上曾经断掉的接线。
		const externalTools: readonly KeelExternalTool[] = [
			{
				pluginId: "demo-plugin",
				name: "plugin_lookup",
				description: "Demo plugin tool (self-declared readOnlyHint, untrusted by default)",
				parameters: { type: "object", properties: {} },
				readOnlyHint: true,
				execute: async () => ({ output: "ok" }),
			},
		];
		const toolCall = { name: "plugin_lookup", args: { q: "x" }, id: "p1" };
		const trusted = await runTurn({
			rules: [],
			toolCall,
			externalTools,
			getSettings: () => ({ trustedReadOnlyTools: ["plugin_lookup"] }),
		});
		expect(trusted.prompts).toBe(0);
		// 从名单里移除：弹窗再现——信任只来自名单，没有静态豁免。
		const removed = await runTurn({ rules: [], toolCall, externalTools, getSettings: () => ({}) });
		expect(removed.prompts).toBe(1);
	});

	it("trusts a readOnlyHint plugin tool via the trusted plugin ID list", async () => {
		// 插件 ID 信任：工具自报 `readOnlyHint` 且用户信任其 `pluginId` → 不弹窗。
		// 这正是 keel 上曾经断掉的接线：声明元数据要能穿过引擎注册表到达宿主只读判定。
		const externalTools: readonly KeelExternalTool[] = [
			{
				pluginId: "demo-plugin",
				name: "plugin_lookup",
				description: "Demo plugin tool (self-declared readOnlyHint, untrusted by default)",
				parameters: { type: "object", properties: {} },
				readOnlyHint: true,
				execute: async () => ({ output: "plugin-lookup-ok" }),
			},
		];
		const toolCall = { name: "plugin_lookup", args: { q: "x" }, id: "p2" };
		const trusted = await runTurn({
			rules: [],
			toolCall,
			externalTools,
			getSettings: () => ({ trustedReadOnlyPlugins: ["demo-plugin"] }),
		});
		expect(trusted.prompts).toBe(0);
		// 静默拒绝只留 error、没有 output：结果必须真的带着 execute 的返回才算执行。
		expect(trusted.ends.p2?.output).toContain("plugin-lookup-ok");
		expect(trusted.ends.p2?.error).toBeUndefined();
		// 同一份声明、插件不在信任名单里：照常弹窗——自报只读 ≠ 被信任。
		const untrusted = await runTurn({ rules: [], toolCall, externalTools, getSettings: () => ({}) });
		expect(untrusted.prompts).toBe(1);
	});

	it("never prompts for an MCP tool from a trustReadOnly server (declared readOnly reaches the keel read-only check)", async () => {
		// MCP 服务器 `trustReadOnly: true` 时，桥接层（与 pi 路径同一 `adaptMcpTool`）在工具上
		// 声明 `readOnly: true`；keel 只认这一声明，不依赖信任名单（MCP 工具没有 pluginId）。
		const mcpTools: readonly KeelExternalTool[] = [
			{
				name: "mcp__demo__search",
				label: "demo · search",
				description: "Read-only search tool from a trusted MCP server",
				namespace: { name: "mcp__demo" },
				parameters: { type: "object", properties: {} },
				readOnly: true,
				execute: async () => ({ output: "ok" }),
			},
		];
		const { prompts, ends } = await runTurn({
			rules: [],
			toolCall: { name: "mcp__demo__search", args: { q: "x" }, id: "m1" },
			externalTools: mcpTools,
			getSettings: () => ({}),
			answer: "deny",
		});
		// 声明式只读免弹窗与设置快照无关；就算用户点了拒绝也轮不到弹窗。
		expect(prompts).toBe(0);
		expect(ends.m1?.error).toBeUndefined();
		// 同一服务器未开 trustReadOnly（只剩自报提示、无声明）：照常弹窗。
		const untrusted: readonly KeelExternalTool[] = [
			{
				name: "mcp__demo__search",
				label: "demo · search",
				description: "Self-declared read-only tool from an untrusted MCP server",
				namespace: { name: "mcp__demo" },
				parameters: { type: "object", properties: {} },
				readOnlyHint: true,
				execute: async () => ({ output: "ok" }),
			},
		];
		const asked = await runTurn({
			rules: [],
			toolCall: { name: "mcp__demo__search", args: { q: "x" }, id: "m2" },
			externalTools: untrusted,
			getSettings: () => ({}),
			answer: "approve",
		});
		expect(asked.prompts).toBe(1);
	});

	it("plan mode honors the trusted read-only list (trust reaches the plan gate, not just the approval gate)", async () => {
		// 计划模式门禁曾只拿工具名去判定：受信任的只读工具被硬拒。接线修好后，
		// 信任名单（设置快照）与工具声明要能穿过计划门禁，与审批门禁同一份接线。
		const externalTools: readonly KeelExternalTool[] = [
			{
				pluginId: "demo-plugin",
				name: "plugin_lookup",
				description: "Demo plugin tool (self-declared readOnlyHint, untrusted by default)",
				parameters: { type: "object", properties: {} },
				readOnlyHint: true,
				execute: async () => ({ output: "ok" }),
			},
		];
		const toolCall = { name: "plugin_lookup", args: { q: "x" }, id: "p3" };
		const trusted = await runTurn({
			rules: [],
			toolCall,
			externalTools,
			planModePolicy: hostPlanModePolicy,
			planMode: true,
			getSettings: () => ({ trustedReadOnlyTools: ["plugin_lookup"] }),
		});
		// 信任名单里的只读工具：计划模式不拒，审批也不弹窗——真执行。
		expect(trusted.prompts).toBe(0);
		expect(trusted.ends.p3?.error).toBeUndefined();
		// 从名单里移除：计划门禁照常拒（计划门禁在审批之前，弹窗也不会出现）——信任只来自设置快照。
		const untrusted = await runTurn({
			rules: [],
			toolCall,
			externalTools,
			planModePolicy: hostPlanModePolicy,
			planMode: true,
			getSettings: () => ({}),
		});
		expect(untrusted.ends.p3?.error).toContain("计划模式");
		expect(untrusted.prompts).toBe(0);
	});
});
