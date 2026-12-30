// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ThinkingBlock } from "./ThinkingBlock";

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function mount(props: Parameters<typeof ThinkingBlock>[0]): HTMLDivElement {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	act(() => {
		root!.render(createElement(ThinkingBlock, props));
	});
	return host;
}

afterEach(() => {
	act(() => root?.unmount());
	root = null;
	host?.remove();
	host = null;
});

// 超过 1500 字才开始就跟满（StreamMarkdown 的平滑阈值），这里刻意写长以稳定断言
const LONG_THINKING =
	"先看下文件树，再决定改哪里。等一下，这个模块的引用关系得先理清楚，不然改完会连带炸掉别处。".repeat(40) +
	"再看看测试怎么写的。";

describe("ThinkingBlock · 折叠态", () => {
	it("wrap=false + 流式中：不渲染正文，head 上给滚动预览光标", () => {
		const el = mount({ thinking: LONG_THINKING, streaming: true, wrap: false, startTimestamp: Date.now() });
		expect(el.querySelector(".thinking-body")).toBeNull();
		expect(el.querySelector(".thinking-head-label")?.textContent?.trim().length ?? 0).toBeGreaterThan(0);
		const track = el.querySelector(".thinking-preview-track");
		expect(track?.textContent).toContain("再看看测试怎么写的");
		expect(track?.querySelector(".stream-cursor")).not.toBeNull();
	});

	it("wrap=false + 收尾：一行摘要，正文仍然不渲染", () => {
		const el = mount({ thinking: LONG_THINKING, streaming: false, wrap: false, startTimestamp: Date.now() });
		expect(el.querySelector(".thinking-body")).toBeNull();
		const summary = el.querySelector(".thinking-summary-text");
		expect(summary?.textContent).toContain("先看下文件树");
		expect(el.querySelector(".thinking-preview-track")).toBeNull();
	});

	it("点 head 才展开正文，再点收起", () => {
		const el = mount({ thinking: LONG_THINKING, streaming: false, wrap: false });
		const head = el.querySelector<HTMLElement>(".thinking-head")!;
		act(() => {
			head.click();
		});
		expect(el.querySelector(".thinking-body")?.textContent).toContain("先看下文件树");
		act(() => {
			head.click();
		});
		expect(el.querySelector(".thinking-body")).toBeNull();
	});
});
