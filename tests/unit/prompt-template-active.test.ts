import { describe, expect, it } from "vitest";
import { activePromptTemplateName, filterPromptTemplatesByName } from "../../web/src/prompt-template-active.js";
import { DEFAULT_PROMPT_TEMPLATE } from "../../server/prompt-composer.js";
import type { UiSettingsPreset } from "../../server/core/runtime/protocol.js";

function makePreset(overrides: Partial<UiSettingsPreset> & { name: string }): UiSettingsPreset {
	return {
		scope: "prompt",
		promptMode: "append",
		customSystemPrompt: "",
		promptTemplate: "",
		promptOverrides: {},
		promptDisabled: [],
		disabledSkills: [],
		disabledExtensions: [],
		reviewPrompt: "",
		reviewDisabledSkills: [],
		...overrides,
	};
}

function makeSettings(overrides: Record<string, unknown> = {}) {
	return {
		presets: [] as UiSettingsPreset[],
		promptTemplate: DEFAULT_PROMPT_TEMPLATE,
		promptOverrides: {} as Record<string, string>,
		promptDisabled: [] as string[],
		...overrides,
	} as Parameters<typeof activePromptTemplateName>[0];
}

describe("activePromptTemplateName", () => {
	it("returns the preset name on exact match", () => {
		const s = makeSettings({
			presets: [makePreset({ name: "other" }), makePreset({ name: "mine", promptTemplate: "{{soul}}" })],
			promptTemplate: "{{soul}}",
		});
		expect(activePromptTemplateName(s)).toBe("mine");
	});

	it("returns the first matching preset when two presets match", () => {
		const s = makeSettings({
			presets: [makePreset({ name: "first" }), makePreset({ name: "second" })],
		});
		expect(activePromptTemplateName(s)).toBe("first");
	});

	it("treats whitespace-only override values as inactive (still matches)", () => {
		const s = makeSettings({
			presets: [makePreset({ name: "ws", promptOverrides: { soul: "   ", tools: "abc" } })],
			promptOverrides: { tools: "abc" },
		});
		expect(activePromptTemplateName(s)).toBe("ws");
	});

	it("matches promptDisabled regardless of order", () => {
		const s = makeSettings({
			presets: [makePreset({ name: "unsorted", promptDisabled: ["tools", "soul", "markers"] })],
			promptDisabled: ["markers", "soul", "tools"],
		});
		expect(activePromptTemplateName(s)).toBe("unsorted");
	});

	it("returns null when the effective template differs", () => {
		const s = makeSettings({
			presets: [makePreset({ name: "no", promptTemplate: "{{soul}}" })],
			promptTemplate: "{{tools}}",
		});
		expect(activePromptTemplateName(s)).toBe(null);
	});

	it("returns null when the matching preset is not scope=prompt", () => {
		const s = makeSettings({
			presets: [makePreset({ name: "full-snapshot", scope: undefined })],
		});
		expect(activePromptTemplateName(s)).toBe(null);
	});

	it("returns null when there are no presets", () => {
		expect(activePromptTemplateName(makeSettings())).toBe(null);
	});

	it("matches empty and whitespace templates via effectiveTemplate normalization", () => {
		const s = makeSettings({
			presets: [makePreset({ name: "default", promptTemplate: "" })],
			promptTemplate: "   ",
		});
		expect(activePromptTemplateName(s)).toBe("default");
	});
});

describe("filterPromptTemplatesByName", () => {
	it("空查询（或纯空白）原样返回全部", () => {
		const list = [{ name: "Alpha" }, { name: "beta" }];
		expect(filterPromptTemplatesByName(list, "")).toEqual(list);
		expect(filterPromptTemplatesByName(list, "   ")).toEqual(list);
	});

	it("按名字做大小写不敏感的包含匹配", () => {
		const list = [{ name: "Alpha" }, { name: "beta" }, { name: "ALPHA beta" }];
		expect(filterPromptTemplatesByName(list, "alpha").map((t) => t.name)).toEqual(["Alpha", "ALPHA beta"]);
		expect(filterPromptTemplatesByName(list, "BETA").map((t) => t.name)).toEqual(["beta", "ALPHA beta"]);
	});

	it("无匹配时返回空数组", () => {
		expect(filterPromptTemplatesByName([{ name: "x" }], "zzz")).toEqual([]);
	});
});
