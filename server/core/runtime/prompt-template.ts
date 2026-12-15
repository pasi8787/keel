/**
 * prompt-template.ts — 提示词模板规范化与「使用中」判定原语（单源）。
 *
 * 服务端渲染（server/prompt-composer.ts）与 web 侧「使用中」判定（web/src/prompt-template-active.ts）
 * 共用：effectiveTemplate 把空模板归一为内置默认；两个规范化函数用于比较预设与当前设置
 * 是否「全等」（空覆盖项剔除、禁用列表与顺序无关）。
 * 本模块不得依赖任何 server/ 或 web/ 代码（frontend-boundaries / core-boundaries 守卫）。
 */

/** 内置默认提示词配置的来源顺序（= 设置面板的行顺序 = DEFAULT_PROMPT_TEMPLATE 的拼装顺序）。 */
export const PROMPT_TOKENS = [
	"soul",
	"guidelines",
	"context",
	"tools",
	"markers",
	"skills",
	"cwd",
	"append",
	"plugin_dev",
] as const;

export type PromptToken = (typeof PROMPT_TOKENS)[number];

/** 内置默认模板的 token 串（空模板 = 它）。 */
export const DEFAULT_PROMPT_TEMPLATE = PROMPT_TOKENS.map((t) => `{{${t}}}`).join("\n\n");

/** 空/纯空白模板归一为内置默认模板。 */
export function effectiveTemplate(template?: string): string {
	const t = (template ?? "").trim();
	return t || DEFAULT_PROMPT_TEMPLATE;
}

/**
 * 覆盖项规范化：剔除值为空/纯空白的项，再按 `k=去首尾空格值` 排序后以 `|` 连接。
 * 用于判定两组覆盖是否等价（「使用中」匹配）。
 */
export function normalizePromptOverrides(overrides?: Record<string, string>): string {
	return Object.entries(overrides ?? {})
		.filter(([, v]) => v.trim())
		.map(([k, v]) => `${k}=${v.trim()}`)
		.sort()
		.join("|");
}

/** 禁用列表规范化：排序后以 `|` 连接（与顺序无关的等价比较）。 */
export function normalizePromptDisabled(list?: string[]): string {
	return [...(list ?? [])].sort().join("|");
}
