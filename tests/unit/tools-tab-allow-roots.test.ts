// @vitest-environment jsdom
/**
 * 「额外审批安全根」(allowRoots) 设置的 UI 行为：
 * 客户端预检（绝对路径 / 去重 / 32 条上限）、行内增删改、错误只回显在列表下方。
 * 服务端归一化（settings-normalize.ts）是最终防线，这里只守 UI 侧的同一条线。
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { LanguageProvider } from "../../web/src/i18n.js";
import {
	ToolsTab,
	ALLOW_ROOTS_MAX,
	checkAllowRootsEntry,
	hasWindowsPathPrefix,
} from "../../web/src/components/settings/ToolsTab.js";
import type { UiSettingsState } from "../../web/src/types.js";

const zhMessages: Record<string, string> = JSON.parse(
	readFileSync(join(process.cwd(), "web/src/i18n/messages/core/zh.json"), "utf8"),
);
const t = (key: string, subs?: Record<string, string | number>) => {
	let text = zhMessages[key] ?? key;
	if (subs) for (const [k, v] of Object.entries(subs)) text = text.replaceAll(`{${k}}`, String(v));
	return text;
};

function settingsFixture(allowRoots: string[]): UiSettingsState {
	return {
		toolApprovalEnabled: true,
		approvalPolicy: { allowAll: false, categories: [] },
		approvalRules: [],
		allowRoots,
	} as unknown as UiSettingsState;
}

function renderToolsTab(allowRoots: string[]) {
	localStorage.setItem("pi-web-ui:lang", "zh");
	const onPatch = vi.fn();
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root: Root = createRoot(container);
	act(() => {
		root.render(
			createElement(
				LanguageProvider,
				null,
				createElement(ToolsTab, {
					settings: settingsFixture(allowRoots),
					plugins: [],
					dshPermission: null,
					isClaude: false,
					isCodex: false,
					piPresetFiltering: false,
					piPresetName: "",
					blockedPresetCount: 0,
					blockedPluginCount: 0,
					isBlockedByPreset: () => false,
					onPatch,
					onOpenApprovalRules: () => {},
				}),
			),
		);
	});
	const commitAdd = (value: string) => {
		const input = container.querySelector<HTMLInputElement>("input[placeholder^='绝对路径']")!;
		const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
		set.call(input, value);
		act(() => input.dispatchEvent(new Event("input", { bubbles: true })));
		act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
	};
	return { container, root, onPatch, commitAdd };
}

describe("checkAllowRootsEntry 客户端预检", () => {
	it("非绝对路径一律拒（相对路径 / 空 / 带空白的相对路径）", () => {
		expect(checkAllowRootsEntry("", [])).toBe("invalid");
		expect(checkAllowRootsEntry("relative/x", [])).toBe("invalid");
		expect(checkAllowRootsEntry("~", [])).toBe("invalid");
	});

	it("绝对路径放行，Windows 盘符路径也放行，两侧空白先 trim", () => {
		expect(checkAllowRootsEntry("/data/scratch", [])).toBeNull();
		expect(checkAllowRootsEntry("C:\\data\\scratch", [])).toBeNull();
		expect(checkAllowRootsEntry("  /data/scratch  ", ["/data/scratch"])).toBe("duplicate");
	});

	it("添加时重复即拒；编辑自身不算重复", () => {
		const list = ["/a", "/b"];
		expect(checkAllowRootsEntry("/b", list)).toBe("duplicate");
		expect(checkAllowRootsEntry("/b", list, 1)).toBeNull();
		expect(checkAllowRootsEntry("/a", list, 1)).toBe("duplicate");
	});

	it("添加受 32 条上限约束，编辑不受", () => {
		const full = Array.from({ length: ALLOW_ROOTS_MAX }, (_, i) => `/root/${i}`);
		expect(checkAllowRootsEntry("/new", full)).toBe("max");
		expect(checkAllowRootsEntry(full[0], full, 0)).toBeNull();
	});

	it("Windows 盘符/UNC 前缀预检仍放行，但警告谓词认得出（只软提醒不拦截）", () => {
		expect(checkAllowRootsEntry("C:\\data\\scratch", [])).toBeNull();
		expect(checkAllowRootsEntry("\\\\server\\share", [])).toBeNull();
		expect(hasWindowsPathPrefix("C:\\data\\scratch")).toBe(true);
		expect(hasWindowsPathPrefix("c:/data")).toBe(true);
		expect(hasWindowsPathPrefix("  C:\\data  ")).toBe(true);
		expect(hasWindowsPathPrefix("\\\\server\\share")).toBe(true);
		expect(hasWindowsPathPrefix("/data/scratch")).toBe(false);
		expect(hasWindowsPathPrefix("relative/x")).toBe(false);
	});
});

describe("ToolsTab allowRoots 列表编辑", () => {
	it("空列表显示占位文案；添加合法路径走 onPatch", () => {
		const { container, root, onPatch, commitAdd } = renderToolsTab([]);
		try {
			expect(container.textContent).toContain(t("allowRootsEmpty"));
			expect(container.querySelector(".prompt-d-list")).toBeNull();

			act(() => commitAdd("/data/scratch"));
			expect(onPatch).toHaveBeenCalledWith({ allowRoots: ["/data/scratch"] });
		} finally {
			act(() => root.unmount());
			container.remove();
		}
	});

	it("相对路径回车被拦：不发 patch，列表下方回显 i18n 错误文案", () => {
		const { container, root, onPatch, commitAdd } = renderToolsTab(["/data/a"]);
		try {
			commitAdd("relative/x");
			expect(onPatch).not.toHaveBeenCalled();
			const warn = container.querySelector(".set-catalog-hint.warn");
			expect(warn?.textContent).toBe(t("allowRootsInvalid"));
		} finally {
			act(() => root.unmount());
			container.remove();
		}
	});

	it("重复路径回车被拦，回显重复文案", () => {
		const { container, root, onPatch, commitAdd } = renderToolsTab(["/data/a"]);
		try {
			commitAdd("/data/a");
			expect(onPatch).not.toHaveBeenCalled();
			expect(container.querySelector(".set-catalog-hint.warn")?.textContent).toBe(t("allowRootsDuplicate"));
		} finally {
			act(() => root.unmount());
			container.remove();
		}
	});

	it("行点击变编辑框：改完回车发新值 patch；删除按钮直接移除", () => {
		const { container, root, onPatch } = renderToolsTab(["/data/a", "/data/b"]);
		try {
			const rows = () => container.querySelectorAll(".prompt-d-item");
			expect(rows().length).toBe(2);

			act(() => rows()[0].querySelector<HTMLElement>(".prompt-d-row")!.click());
			const edit = container.querySelector<HTMLInputElement>(".prompt-d-item .prompt-d-tpl-input")!;
			const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
			set.call(edit, "/data/a2");
			act(() => edit.dispatchEvent(new Event("input", { bubbles: true })));
			act(() => edit.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
			expect(onPatch).toHaveBeenCalledWith({ allowRoots: ["/data/a2", "/data/b"] });

			act(() => container.querySelector<HTMLElement>(".prompt-d-item .prompt-d-ico.danger")!.click());
			expect(onPatch).toHaveBeenLastCalledWith({ allowRoots: ["/data/b"] });
		} finally {
			act(() => root.unmount());
			container.remove();
		}
	});

	it("Windows 盘符路径回车照样入列（保存不被拦），同一错误槽回显软警告", () => {
		const { container, root, onPatch, commitAdd } = renderToolsTab([]);
		try {
			act(() => commitAdd("C:\\data\\scratch"));
			expect(onPatch).toHaveBeenCalledWith({ allowRoots: ["C:\\data\\scratch"] });
			expect(container.querySelector(".set-catalog-hint.warn")?.textContent).toBe(t("allowRootsWindowsPath"));
		} finally {
			act(() => root.unmount());
			container.remove();
		}
	});

	it("UNC 路径添加后回显软警告，再输入即清除；合法路径添加不显示警告", () => {
		const a = renderToolsTab([]);
		try {
			act(() => a.commitAdd("\\\\server\\share"));
			expect(a.onPatch).toHaveBeenCalledWith({ allowRoots: ["\\\\server\\share"] });
			expect(a.container.querySelector(".set-catalog-hint.warn")?.textContent).toBe(t("allowRootsWindowsPath"));

			const input = a.container.querySelector<HTMLInputElement>("input[placeholder^='绝对路径']")!;
			const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
			set.call(input, "/data");
			act(() => input.dispatchEvent(new Event("input", { bubbles: true })));
			expect(a.container.querySelector(".set-catalog-hint.warn")).toBeNull();
		} finally {
			act(() => a.root.unmount());
			a.container.remove();
		}

		const b = renderToolsTab([]);
		try {
			act(() => b.commitAdd("/data/ok"));
			expect(b.onPatch).toHaveBeenCalledWith({ allowRoots: ["/data/ok"] });
			expect(b.container.querySelector(".set-catalog-hint.warn")).toBeNull();
		} finally {
			act(() => b.root.unmount());
			b.container.remove();
		}
	});

	it("编辑成 Windows 路径：patch 照发，编辑框内回显软警告且编辑框保留", () => {
		const { container, root, onPatch } = renderToolsTab(["/data/a"]);
		try {
			act(() => container.querySelector<HTMLElement>(".prompt-d-row")!.click());
			const edit = container.querySelector<HTMLInputElement>(".prompt-d-item .prompt-d-tpl-input")!;
			const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
			set.call(edit, "\\\\server\\share");
			act(() => edit.dispatchEvent(new Event("input", { bubbles: true })));
			act(() => edit.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
			expect(onPatch).toHaveBeenCalledWith({ allowRoots: ["\\\\server\\share"] });
			expect(container.querySelector(".prompt-d-item .set-catalog-hint.warn")?.textContent).toBe(
				t("allowRootsWindowsPath"),
			);
			expect(container.querySelector(".prompt-d-item .prompt-d-tpl-input")).not.toBeNull();
		} finally {
			act(() => root.unmount());
			container.remove();
		}
	});

	it("达到 32 条上限时添加按钮禁用", () => {
		const { container, root } = renderToolsTab(Array.from({ length: ALLOW_ROOTS_MAX }, (_, i) => `/root/${i}`));
		try {
			const btn = container.querySelector<HTMLButtonElement>("button[title='添加']")!;
			expect(btn.disabled).toBe(true);
		} finally {
			act(() => root.unmount());
			container.remove();
		}
	});
});
