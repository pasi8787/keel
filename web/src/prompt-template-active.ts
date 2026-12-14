/**
 * prompt-template-active.ts — 提示词模板「使用中」判定单源。
 * 模板规范化原语（effectiveTemplate / 覆盖与禁用列表规范化）与服务端共用，
 * 单源在 server/core/runtime/prompt-template.ts。
 */
import {
	effectiveTemplate,
	normalizePromptDisabled,
	normalizePromptOverrides,
} from "../../server/core/runtime/prompt-template.js";
import type { UiSettingsState } from "./types";

export type PromptTemplateSettings = Pick<
	UiSettingsState,
	"presets" | "promptTemplate" | "promptOverrides" | "promptDisabled"
>;

/**
 * 「使用中」标记单源：在服务端回显设置里找第一个字段完全一致的 prompt 预设名。
 * 匹配规则：effectiveTemplate 归一后相等 + 覆盖项（k=v、trim、排序）相等 + 禁用列表排序后相等。
 */
export function activePromptTemplateName(s: PromptTemplateSettings): string | null {
	const activeTpl = effectiveTemplate(s.promptTemplate);
	const activeOv = normalizePromptOverrides(s.promptOverrides);
	const activeList = normalizePromptDisabled(s.promptDisabled);
	for (const p of s.presets) {
		if (p.scope !== "prompt") continue;
		if (effectiveTemplate(p.promptTemplate) !== activeTpl) continue;
		if (normalizePromptOverrides(p.promptOverrides) !== activeOv) continue;
		if (normalizePromptDisabled(p.promptDisabled) !== activeList) continue;
		return p.name;
	}
	return null;
}

/**
 * 提示词模板搜索过滤（输入框模板选择器菜单用）：按名字做大小写不敏感的包含匹配；
 * 空查询（或纯空白）原样返回全部。纯函数，无副作用。
 */
export function filterPromptTemplatesByName<T extends { name: string }>(templates: readonly T[], query: string): T[] {
	const q = query.trim().toLowerCase();
	if (!q) return [...templates];
	return templates.filter((tpl) => tpl.name.toLowerCase().includes(q));
}
