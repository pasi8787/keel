import { describe, expect, it } from "vitest";
import type { AgentCapabilities, AgentEventSink } from "./driver-base.js";
import { MockAgentDriver } from "./drivers/mock-driver.js";
import { findDanglingToolCalls } from "../core/runtime/dangling-tools.js";
import { listSeatElsewhere } from "./seat-takeover.js";
import { emitSessionFrame } from "../session-frame.js";
import { SessionIndex } from "../session-index.js";
import { ResidencyRegistry } from "../residency.js";
import { startRealSeat } from "../testing/real-env/index.js";

/**
 * 真机 A 档：`steer: false` 引擎（agy / codex / dsh 形态）的「打断并发送」与「排队」并存（#1274），
 * 以及跨席位 elsewhere 的 engine 字段（#1275）。
 */
class SteerlessDriver extends MockAgentDriver {
	readonly capabilities: AgentCapabilities = { ...new MockAgentDriver(".").capabilities, supportsSteering: false };
	private releaseTool!: () => void;
	private startedTool!: () => void;
	readonly toolStartedP = new Promise<void>((r) => (this.startedTool = r));
	readonly toolReleaseP = new Promise<void>((r) => (this.releaseTool = r));
	readonly prompts: string[] = [];

	override async sendPrompt(prompt: string, _attachments: unknown, sink: AgentEventSink): Promise<void> {
		this.prompts.push(prompt);
		if (prompt.includes("SLOW_TOOL")) {
			sink.onToolStart("call_slow_1", "bash", { command: "sleep 30" });
			this.startedTool();
			await this.toolReleaseP;
			sink.onToolEnd("call_slow_1", { output: "done" });
			sink.onTextDelta("slow finished");
			sink.onTurnComplete({ usage: { inputTokens: 1, outputTokens: 1 }, contextTokens: 10, model: "m" });
			return;
		}
		sink.onTextDelta(`REPLY_TO:${prompt}`);
		sink.onTurnComplete({ usage: { inputTokens: 1, outputTokens: 1 }, contextTokens: 10, model: "m" });
	}

	override async abort(): Promise<void> {
		this.releaseTool();
	}

	releaseNow(): void {
		this.releaseTool();
	}
}

describe("真机 A 档：steer:false 打断并发送与排队并存（#1274）", () => {
	it("工具执行期 interrupt:true 立即中止并发送新消息；既有排队保留；不留悬空 toolCall", async () => {
		const drivers: SteerlessDriver[] = [];
		const seat = await startRealSeat({
			engine: "claude",
			driverFactory: (cwd) => {
				const d = new SteerlessDriver(cwd);
				drivers.push(d);
				return d;
			},
		});
		try {
			expect(seat.session.getCapabilities?.().steer).toBe(false);
			const first = seat.session.prompt("SLOW_TOOL 先挂一个工具");
			await drivers[0]!.toolStartedP;
			await seat.waitFor(() => seat.state()?.isStreaming === true);

			// 先排一条队
			await seat.session.submitPrompt!({ text: "已排队的第三条", queue: true, clientId: "q-1" });
			await seat.waitFor(() => (seat.state()?.queue.followUp ?? []).includes("已排队的第三条"));

			// 显式打断重发
			await seat.session.submitPrompt!({
				text: "立即打断并执行这条",
				queue: false,
				interrupt: true,
				clientId: "i-1",
			} as any);
			await first;
			await seat.waitFor(
				() => {
					const msgs = seat.state()?.messages ?? [];
					return JSON.stringify(msgs).includes("REPLY_TO:立即打断并执行这条");
				},
				{ timeoutMs: 10_000, label: "打断后的新消息已被执行" },
			);

			// 既有排队消息不丢失，随后也被执行
			await seat.waitFor(() => JSON.stringify(seat.state()?.messages ?? []).includes("REPLY_TO:已排队的第三条"), {
				timeoutMs: 10_000,
				label: "原排队消息随后执行",
			});
			expect(drivers[0]!.prompts).toEqual(["SLOW_TOOL 先挂一个工具", "立即打断并执行这条", "已排队的第三条"]);
			expect(seat.notices().some((n) => n.includes("正在打断当前任务并发送新消息"))).toBe(true);
			// 打断场景不重复发「已停止生成」
			expect(seat.notices()).not.toContain("已停止生成");

			// 历史转录无悬空 toolCall
			const stateMsgs = (seat.state()?.messages ?? []) as any[];
			const toolCalls = stateMsgs.flatMap((m) =>
				(m.content ?? []).filter((b: any) => b.type === "toolCall").map((b: any) => b.id),
			);
			for (const tcId of toolCalls) {
				const results = stateMsgs.filter((m) => m.role === "toolResult" && m.toolCallId === tcId);
				expect(results.length).toBe(1);
			}
		} finally {
			await seat.dispose();
		}
	}, 30_000);

	it("queue:true 在工具执行期不中止当前轮、只排一条 followUp，回合结束后自动执行", async () => {
		const drivers: SteerlessDriver[] = [];
		const seat = await startRealSeat({
			driverFactory: (cwd) => {
				const d = new SteerlessDriver(cwd);
				drivers.push(d);
				return d;
			},
		});
		try {
			const first = seat.session.prompt("SLOW_TOOL 再挂一次");
			await drivers[0]!.toolStartedP;
			await seat.session.submitPrompt!({ text: "只排队不打断", queue: true, clientId: "q-9" });
			await new Promise((r) => setTimeout(r, 150));
			expect(drivers[0]!.prompts).toEqual(["SLOW_TOOL 再挂一次"]);
			expect(seat.notices()).toContain("已加入排队，将在当前回复生成完成后自动发送");
			drivers[0]!.releaseNow();
			await first;
			await seat.waitFor(() => drivers[0]!.prompts.includes("只排队不打断"), { timeoutMs: 10_000 });
		} finally {
			await seat.dispose();
		}
	}, 30_000);
});

describe("真机 A 档：elsewhere 携带 engine（#1275）", () => {
	it("listSeatElsewhere 每条都带 engine，且 buildSessionRows 在该通用引擎下保留 streaming 与 elsewhere", async () => {
		const seatA = await startRealSeat({
			engine: "claude",
			clientId: "seat-A",
			driverFactory: (cwd) => {
				const d = new SteerlessDriver(cwd);
				return new Proxy(d, {
					get(target, prop) {
						if (prop === "sendPrompt") {
							return async (p: string, _a: unknown, sink: AgentEventSink) => {
								sink.onTextDelta("streaming...");
								await target.toolReleaseP;
								sink.onTurnComplete({ usage: { inputTokens: 1, outputTokens: 1 }, contextTokens: 10, model: "m" });
							};
						}
						return (target as any)[prop];
					},
				});
			},
		});
		const seatB = await startRealSeat({ engine: "claude", clientId: "seat-B" });
		try {
			const p = seatA.session.prompt("SLOW live");
			void p.catch(() => {});
			await seatA.waitFor(() => seatA.state()?.isStreaming === true);
			const sessions = (seatA.service as any).sessions as Map<string, any>;
			const otherSessions = new Map(sessions);
			otherSessions.set("seat-B", (seatB.service as any).sessions.get("seat-B"));
			const rows = listSeatElsewhere(otherSessions as any, "seat-B");
			expect(rows.length).toBeGreaterThan(0);
			for (const r of rows) expect(r.engine).toBe("claude");

			// 投影到 session_rows 时 engine="claude" 不再漏掉 elsewhere
			const source = {
				engine: "claude" as const,
				list: () =>
					rows.map((r) => ({
						key: { engine: "claude", id: r.convId ?? "x" },
						project: r.cwd,
						title: r.title,
						messageCount: 1,
						modified: Date.now(),
						persisted: true,
					})) as any,
			};
			const index = new SessionIndex({ sources: [source] });
			const residency = new ResidencyRegistry();
			const frames: any[] = [];
			emitSessionFrame(
				{ send: (m: any) => frames.push(m) },
				{
					project: rows[0]!.cwd,
					engine: "claude",
					index,
					residency,
					elsewhere: rows,
				},
			);
			const sessionRows = frames[0]?.rows ?? [];
			expect(sessionRows.some((r: any) => r.activity.streaming === true && r.activity.elsewhere)).toBe(true);
		} finally {
			await seatA.dispose();
			await seatB.dispose();
		}
	}, 30_000);
});
