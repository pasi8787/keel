/**
 * 宿主侧「这次调用算不算只读」的窄桥（动作级语义单源在 `server/core/runtime/plan-mode.ts`：
 * `readOnlyToolCallAllowed`，如 `worktree list`）。
 *
 * 为什么多一层：独立引擎（`server/keel-engine/`）零依赖 `server/core/runtime/`，而「哪个
 * 动作算只读」是产品语义；引擎审批中间件只收一个 `shouldGate` 判定——工具级走引擎单源
 * `isReadOnlyTool`（capabilities / readOnly 标记），动作级走这里。
 * 不给 = 该引擎只有工具级只读判定，没有动作级豁免。
 * 第三个参数是设置快照里的信任名单（`trustedReadOnlyTools` / `trustedReadOnlyPlugins`，
 * 即 `ReadOnlyCheckContext` 的子集）：不传 = 只有静态动作名单，插件只读提示一律照常弹窗。
 * 第四个参数是宿主侧工具声明（带 `readOnlyHint` / `pluginId` 等只读元数据的对象）：
 * 不传 = 插件 ID 信任无从读取，自报只读一律照常弹窗（与 pi 侧 `toolDef` 上下文同构）。
 */
import {
	attachToolReadOnlyMeta,
	readOnlyToolCallAllowed,
	type ReadOnlyCheckContext,
	type ToolReadOnlyMeta,
} from "./core/runtime/plan-mode.js";

export type HostReadOnlyTrust = Pick<ReadOnlyCheckContext, "trustedReadOnlyTools" | "trustedReadOnlyPlugins">;

export type HostReadOnlyCall = (
	toolName: string,
	args: Record<string, unknown>,
	trust?: HostReadOnlyTrust,
	/** 宿主侧工具声明（携带 `readOnlyHint` / `pluginId` 只读元数据）；引擎注册表里的 ToolDef 不带元数据，由门禁按名回取。 */
	toolDef?: unknown,
) => boolean;

export const hostReadOnlyCall: HostReadOnlyCall = (toolName, args, trust, toolDef) =>
	readOnlyToolCallAllowed(toolName, args, { ...trust, toolDef });

/** 给工具对象挂宿主侧只读声明元数据（`attachToolReadOnlyMeta` 的桥版本：`server/keel-engine/**` 不直连 `core/runtime`）。 */
export function hostAttachToolReadOnlyMeta(def: object, meta: ToolReadOnlyMeta): void {
	attachToolReadOnlyMeta(def, meta);
}
