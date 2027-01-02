/**
 * 提示词模板 chip 在输入框工具栏的落位：钉在「思考等级」下拉条目之后。
 *
 * ChatInput.tsx 已贴着 frontend-arch-guard 的行数棘轮上限，落位计算放在本文件；
 * chip 本体仍是 prop 驱动的 ReactNode（不是插槽条目），这里只算 start 切片的插入下标。
 */
import type { UiSlotEntry } from "../../ui-slots";

/** 「思考等级」下拉的条目 id；chip 默认插它正后方。 */
const ANCHOR_ID = "host:composer-thinking";
/** 兜底阈值：锚点条目被隐藏时，插到 order 超过它（思考自身 order=130）的首个条目之前。 */
const ANCHOR_ORDER = 130;

/**
 * 计算 chip 在可见 start 条目里的插入下标：
 * 正常插在锚点条目之后；锚点隐藏时退到 order > 130 的首个条目前；再无则收尾。
 */
export function promptTemplateChipIndex(start: UiSlotEntry[]): number {
	const anchorIdx = start.findIndex((it) => it.id === ANCHOR_ID);
	if (anchorIdx >= 0) return anchorIdx + 1;
	const fallbackIdx = start.findIndex((it) => it.order > ANCHOR_ORDER);
	return fallbackIdx >= 0 ? fallbackIdx : start.length;
}
