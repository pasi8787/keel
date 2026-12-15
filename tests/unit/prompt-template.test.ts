import { describe, expect, it } from "vitest";
import {
	DEFAULT_PROMPT_TEMPLATE,
	PROMPT_TOKENS,
	effectiveTemplate,
	normalizePromptDisabled,
	normalizePromptOverrides,
} from "../../server/core/runtime/prompt-template.js";

describe("prompt-template 共享规范化原语", () => {
	it("空/纯空白模板归一为内置默认", () => {
		expect(effectiveTemplate("")).toBe(DEFAULT_PROMPT_TEMPLATE);
		expect(effectiveTemplate("   ")).toBe(DEFAULT_PROMPT_TEMPLATE);
		expect(effectiveTemplate(undefined)).toBe(DEFAULT_PROMPT_TEMPLATE);
		expect(effectiveTemplate("{{soul}}")).toBe("{{soul}}");
	});

	it("DEFAULT_PROMPT_TEMPLATE 按 PROMPT_TOKENS 顺序拼装", () => {
		expect(DEFAULT_PROMPT_TEMPLATE).toBe(PROMPT_TOKENS.map((t) => `{{${t}}}`).join("\n\n"));
	});

	it("normalizePromptOverrides 剔除空项、trim 值、与键序无关", () => {
		expect(normalizePromptOverrides({ b: " 2 ", a: "1", c: "  " })).toBe("a=1|b=2");
		expect(normalizePromptOverrides({ a: "1", b: "2" })).toBe(normalizePromptOverrides({ b: "2", a: "1" }));
		expect(normalizePromptOverrides(undefined)).toBe("");
	});

	it("normalizePromptDisabled 与顺序无关", () => {
		expect(normalizePromptDisabled(["b", "a"])).toBe(normalizePromptDisabled(["a", "b"]));
		expect(normalizePromptDisabled(undefined)).toBe("");
	});
});
