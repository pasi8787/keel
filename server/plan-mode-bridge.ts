/**
 * 计划模式的宿主策略（单源在 `server/core/runtime/plan-mode.ts`：`planModeDenial` + `buildPlanModePrompt`）。
 *
 * 为什么要多这一层：独立引擎（`keel-engine/` 与 `server/keel-engine/`）零依赖 `server/core/runtime/`，
 * 而「什么算只读」「计划模式该说什么」都是产品语义。于是语义留在宿主，引擎只收两个窄口：
 * 拒绝判定 `denial(toolName, args) → 原因 | null` 与提示词 `prompt(mode, custom)`。
 */
import { buildPlanModePrompt, planModeDenial } from "./core/runtime/plan-mode.js";
import type { HostReadOnlyTrust } from "./readonly-bridge.js";

/** 每次调用的只读校验上下文（`ReadOnlyCheckContext` 的子集）：信任名单来自设置快照，声明由门禁按名回取。 */
export interface HostPlanModeContext {
	readonly trust?: HostReadOnlyTrust;
	/** 宿主侧工具声明（带 `readOnlyHint` / `pluginId` 只读元数据）；不传 = 插件 ID 信任无从读取。 */
	readonly toolDef?: unknown;
}

export interface HostPlanModePolicy {
	/** 返回拒绝原因；`null` = 放行（只读工具、只读命令、`plan_update` …）。第三参是每次调用的信任名单与工具声明（只读信任接线，不传 = 只认静态名单）。 */
	readonly denial: (toolName: string, args: Record<string, unknown>, context?: HostPlanModeContext) => string | null;
	/** 计划模式提示词：`append` 追加在系统提示词后，`replace` 且填了自定义文案时整体替换。 */
	readonly prompt: (mode: "append" | "replace", custom: string) => string;
}

export const hostPlanModePolicy: HostPlanModePolicy = {
	denial: (toolName, args, context) =>
		planModeDenial(toolName, args, { ...context?.trust, toolDef: context?.toolDef })?.reason ?? null,
	prompt: (mode, custom) => buildPlanModePrompt(mode, custom),
};
