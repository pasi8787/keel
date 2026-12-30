import { describe, expect, it } from "vitest";
import {
	buildConversationAnalysis,
	cacheHitRateOf,
	median,
	promptTokensOf,
	type AnalysisTokens,
} from "./conversation-analysis";
import type { UiMessage } from "./types";

function user(id: string, timestamp: number, text: string): UiMessage {
	return { id, role: "user", timestamp, content: [{ type: "text", text }] };
}

function assistant(
	id: string,
	timestamp: number,
	durationMs: number,
	usage?: Partial<AnalysisTokens>,
	cost = 0,
): UiMessage {
	return {
		id,
		role: "assistant",
		timestamp,
		durationMs,
		model: "test-model",
		content: [{ type: "text", text: "ok" }],
		...(usage ? { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...usage } } : {}),
		...(cost > 0 ? { usageCost: cost } : {}),
	};
}

function toolResult(id: string, timestamp: number, durationMs: number, name: string, isError = false): UiMessage {
	return {
		id,
		role: "toolResult",
		timestamp,
		durationMs,
		toolName: name,
		isError,
		content: [{ type: "text", text: "done" }],
	};
}

describe("buildConversationAnalysis", () => {
	it("把消息拆成轮次与步骤，耗时按绝对时间排布", () => {
		const messages: UiMessage[] = [
			user("u1", 1_000, "  跑一下测试  "),
			assistant("a1", 1_500, 2_000, { input: 100, output: 200, cacheRead: 900, cacheWrite: 0 }, 0.01),
			toolResult("t1", 4_000, 500, "bash"),
			assistant("a2", 4_600, 1_400, { input: 50, output: 100, cacheRead: 1_000, cacheWrite: 0 }, 0.005),
			user("u2", 9_000, "谢谢"),
			assistant("a3", 9_200, 800, { input: 10, output: 40, cacheRead: 0, cacheWrite: 300 }, 0.001),
		];
		const analysis = buildConversationAnalysis(messages);

		expect(analysis.turns).toHaveLength(2);
		const [first, second] = analysis.turns;
		expect(first!.index).toBe(1);
		expect(first!.prompt).toBe("跑一下测试");
		expect(first!.startedAt).toBe(1_000);
		expect(first!.endedAt).toBe(6_000);
		expect(first!.durationMs).toBe(5_000);
		expect(first!.modelMs).toBe(3_400);
		expect(first!.toolMs).toBe(500);
		expect(first!.idleMs).toBe(1_100);
		expect(first!.toolCount).toBe(1);
		expect(first!.cost).toBeCloseTo(0.015, 6);
		expect(first!.outputTokens).toBe(300);
		expect(first!.speed).toBeCloseTo((300 / 3_400) * 1000, 6);
		expect(first!.cacheHitRate).toBeCloseTo(1_900 / 2_050, 6);
		expect(first!.contextTokens).toBe(1_000);

		expect(second!.index).toBe(2);
		expect(second!.prompt).toBe("谢谢");
		expect(second!.durationMs).toBe(1_000);
		expect(second!.idleMs).toBe(200);
		expect(second!.contextTokens).toBe(310);

		expect(analysis.cumulativeCost.at(-1)).toBeCloseTo(0.016, 6);
		expect(analysis.steps.map((step) => step.kind)).toEqual(["prompt", "model", "tool", "model", "prompt", "model"]);
		expect(analysis.steps[2]!.start).toBe(3_500);
		expect(analysis.steps[2]!.name).toBe("bash");
	});

	it("工具耗时按类型聚合，带占比与失败次数", () => {
		const messages: UiMessage[] = [
			user("u1", 0, "go"),
			toolResult("t1", 300, 300, "bash"),
			toolResult("t2", 900, 600, "bash", true),
			toolResult("t3", 1_300, 400, "read_file"),
		];
		const analysis = buildConversationAnalysis(messages);

		expect(analysis.toolStats.map((row) => row.name)).toEqual(["bash", "read_file"]);
		const bash = analysis.toolStats[0]!;
		expect(bash.count).toBe(2);
		expect(bash.totalMs).toBe(900);
		expect(bash.avgMs).toBe(450);
		expect(bash.maxMs).toBe(600);
		expect(bash.errorCount).toBe(1);
		expect(bash.share).toBeCloseTo(900 / 1_300, 6);
		expect(analysis.totals.toolCount).toBe(3);
		expect(analysis.totals.errorCount).toBe(1);
		expect(analysis.slowest[0]!.durationMs).toBe(600);
	});

	it("codemode 内部调用单独成表，不混进顶层工具占比", () => {
		const messages: UiMessage[] = [
			user("u1", 0, "go"),
			{
				id: "t1",
				role: "toolResult",
				timestamp: 1_000,
				durationMs: 1_000,
				toolName: "codemode",
				content: [{ type: "text", text: "ok" }],
				details: {
					calls: [
						{ name: "read_file", durationMs: 120, status: "ok" },
						{ name: "read_file", durationMs: 80, status: "error" },
					],
				},
			},
		];
		const analysis = buildConversationAnalysis(messages);

		expect(analysis.toolStats.map((row) => row.name)).toEqual(["codemode"]);
		expect(analysis.nestedToolStats).toHaveLength(1);
		expect(analysis.nestedToolStats[0]).toMatchObject({
			name: "read_file",
			count: 2,
			totalMs: 200,
			avgMs: 100,
			maxMs: 120,
			errorCount: 1,
		});
	});

	it("缺耗时的 assistant 步骤用下一步起点估算并打标记", () => {
		const messages: UiMessage[] = [
			user("u1", 0, "go"),
			{ id: "a1", role: "assistant", timestamp: 100, content: [{ type: "text", text: "ok" }] },
			toolResult("t1", 900, 300, "bash"),
		];
		const analysis = buildConversationAnalysis(messages);
		const model = analysis.steps.find((step) => step.kind === "model")!;

		expect(model.durationMs).toBe(500);
		expect(model.estimated).toBe(true);
		expect(analysis.turns[0]!.modelMs).toBe(500);
	});

	it("首字延迟优先用实测采样，缺失时退回模型步骤起点估算", () => {
		const messages: UiMessage[] = [
			user("u1", 1_000, "go"),
			assistant("a1", 1_400, 2_000, { input: 10, output: 10 }),
			user("u2", 10_000, "again"),
			assistant("a2", 10_250, 1_000, { input: 10, output: 10 }),
		];
		const analysis = buildConversationAnalysis(messages, { firstTokenAt: { a1: 1_180 } });

		expect(analysis.turns[0]!.ttftMs).toBe(180);
		expect(analysis.turns[0]!.ttftEstimated).toBe(false);
		expect(analysis.turns[1]!.ttftMs).toBe(250);
		expect(analysis.turns[1]!.ttftEstimated).toBe(true);
		expect(analysis.totals.medianTtftMs).toBe(215);
	});

	it("总览把空闲时间算进会话跨度，但不写进工具耗时", () => {
		const messages: UiMessage[] = [
			user("u1", 0, "a"),
			assistant("a1", 100, 400, { input: 5, output: 5 }, 0.002),
			user("u2", 10_000, "b"),
			assistant("a2", 10_100, 400, { input: 5, output: 5 }, 0.002),
		];
		const analysis = buildConversationAnalysis(messages);

		expect(analysis.totals.totalMs).toBe(10_500);
		expect(analysis.totals.activeMs).toBe(800);
		expect(analysis.totals.idleMs).toBe(9_700);
		expect(analysis.totals.cost).toBeCloseTo(0.004, 6);
		expect(analysis.totals.speed).toBeCloseTo((10 / 800) * 1000, 6);
	});

	it("空对话给出空结果而不是抛错", () => {
		const analysis = buildConversationAnalysis([]);
		expect(analysis.turns).toEqual([]);
		expect(analysis.steps).toEqual([]);
		expect(analysis.toolStats).toEqual([]);
		expect(analysis.totals.totalMs).toBe(0);
		expect(analysis.totals.startedAt).toBeNull();
		expect(analysis.totals.cacheHitRate).toBeNull();
	});

	it("提示词大小与缓存命中率按输入总量算", () => {
		expect(promptTokensOf({ input: 100, output: 5, cacheRead: 300, cacheWrite: 100 })).toBe(500);
		expect(promptTokensOf(null)).toBe(0);
		expect(cacheHitRateOf({ input: 100, output: 0, cacheRead: 300, cacheWrite: 100 })).toBeCloseTo(0.6, 6);
		expect(cacheHitRateOf({ input: 0, output: 5, cacheRead: 0, cacheWrite: 0 })).toBeNull();
	});

	it("中位数对奇数偶数与空数组都对", () => {
		expect(median([])).toBeNull();
		expect(median([5])).toBe(5);
		expect(median([1, 3, 2])).toBe(2);
		expect(median([4, 1, 3, 2])).toBe(2.5);
	});
});
