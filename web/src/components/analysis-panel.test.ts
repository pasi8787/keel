// @vitest-environment jsdom
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { AnalysisPanel } from "./AnalysisPanel";
import type { UiMessage } from "../types";

function sampleMessages(): UiMessage[] {
	return [
		{ id: "u1", role: "user", timestamp: 1_000, content: [{ type: "text", text: "跑一下测试" }] },
		{
			id: "a1",
			role: "assistant",
			timestamp: 1_400,
			durationMs: 2_000,
			model: "m",
			content: [{ type: "text", text: "ok" }],
			usageCost: 0.01,
			usage: { input: 100, output: 200, cacheRead: 900, cacheWrite: 0 },
		},
		{
			id: "t1",
			role: "toolResult",
			timestamp: 4_000,
			durationMs: 500,
			toolName: "bash",
			isError: false,
			content: [{ type: "text", text: "ok" }],
		},
		{
			id: "a2",
			role: "assistant",
			timestamp: 4_600,
			durationMs: 1_400,
			model: "m",
			content: [{ type: "text", text: "done" }],
			usageCost: 0.005,
			usage: { input: 50, output: 100, cacheRead: 1_000, cacheWrite: 0 },
		},
	] as UiMessage[];
}

describe("AnalysisPanel", () => {
	it("渲染时间线分段、工具表与指标曲线", () => {
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const anchor = createRef<HTMLElement>();
		const messages = sampleMessages();

		act(() => {
			root.render(createElement(AnalysisPanel, { messages, firstTokenAt: { a1: 1_600 }, anchor, onClose: () => {} }));
		});

		const panel = document.body.querySelector(".analysis-panel");
		expect(panel).not.toBeNull();
		expect(panel!.querySelectorAll(".analysis-track")).toHaveLength(1);
		expect(panel!.querySelectorAll(".analysis-seg")).toHaveLength(4);
		expect(panel!.querySelector('.analysis-seg[data-kind="prompt"]')).not.toBeNull();
		expect(panel!.querySelectorAll('.analysis-seg[data-kind="model"]')).toHaveLength(2);
		expect(panel!.querySelectorAll('.analysis-seg[data-kind="tool"]')).toHaveLength(1);
		expect(panel!.querySelectorAll(".analysis-tools tbody tr")).toHaveLength(1);
		expect(panel!.querySelectorAll(".analysis-chart")).toHaveLength(5);
		expect(panel!.textContent).toContain("bash");
		// 首字延迟有实测采样 → 不该出现「估算」提示
		expect(panel!.textContent).not.toContain("≈");

		act(() => root.unmount());
		host.remove();
	});

	it("没有消息时只给空态", () => {
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		act(() => {
			root.render(
				createElement(AnalysisPanel, {
					messages: [],
					firstTokenAt: {},
					anchor: createRef<HTMLElement>(),
					onClose: () => {},
				}),
			);
		});

		const panel = document.body.querySelector(".analysis-panel");
		expect(panel).not.toBeNull();
		expect(panel!.querySelector(".analysis-panel-empty")).not.toBeNull();
		expect(panel!.querySelector(".analysis-track")).toBeNull();

		act(() => root.unmount());
		host.remove();
	});
});
