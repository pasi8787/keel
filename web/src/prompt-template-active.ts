import { effectiveTemplate } from "../../server/prompt-composer.js";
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
	const normOv = (m: Record<string, string> | undefined) =>
		Object.entries(m ?? {})
			.filter(([, v]) => v.trim())
			.map(([k, v]) => `${k}=${v.trim()}`)
			.sort()
			.join("|");
	const normList = (l: string[] | undefined) => [...(l ?? [])].sort().join("|");
	const activeTpl = effectiveTemplate(s.promptTemplate);
	const activeOv = normOv(s.promptOverrides);
	const activeList = normList(s.promptDisabled);
	for (const p of s.presets) {
		if (p.scope !== "prompt") continue;
		if (effectiveTemplate(p.promptTemplate) !== activeTpl) continue;
		if (normOv(p.promptOverrides) !== activeOv) continue;
		if (normList(p.promptDisabled) !== activeList) continue;
		return p.name;
	}
	return null;
}
