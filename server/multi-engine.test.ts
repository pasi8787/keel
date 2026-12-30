import { describe, expect, it } from "vitest";
import { MultiEngineBroker } from "./multi-engine.js";
import type { DispatchSession, EngineService } from "./engine-service.js";
import type { EngineId, ServerMessage, SessionRow } from "../shared/protocol.js";

function row(engine: EngineId, id: string, over: Partial<SessionRow> = {}): SessionRow {
	return {
		key: { engine, id },
		project: "/repo/app",
		title: id,
		displayName: id,
		firstMessage: id,
		messageCount: 1,
		modified: 1_000,
		pinned: false,
		persisted: true,
		resident: false,
		activity: {},
		...over,
	};
}

function hasLegacySessionsFrame(sent: ServerMessage[]): boolean {
	return (sent as { type: string }[]).some((m) => m.type === "sessions");
}

function setup() {
	const sent: ServerMessage[] = [];
	const sinks = new Map<EngineId, (msg: ServerMessage) => void>();
	const serviceOf = (engine: EngineId): EngineService =>
		({
			attach: async (_clientId: string, sink: (msg: ServerMessage) => void) => {
				sinks.set(engine, sink);
				return { cwd: "/repo/app" } as unknown as DispatchSession;
			},
			detach: () => {},
		}) as unknown as EngineService;
	const broker = new MultiEngineBroker({
		clientId: "client-1",
		initialEngine: "pi",
		allEngines: ["pi", "claude"],
		ensureEngine: serviceOf,
		probeEngine: async () => ({ installed: true }),
		send: (msg) => {
			sent.push(msg);
		},
		sendShared: () => {},
		buildReady: () => ({ type: "heartbeat" }),
		onEngineChanged: () => {},
	});
	return { broker, sent, sinks };
}

describe("MultiEngineBroker · session_rows 推导引擎归属路由", () => {
	it("session_rows 到达后：行 id / 地址都能解析到引擎，且不再发旧 sessions 帧", async () => {
		const { broker, sent, sinks } = setup();
		await broker.ensureAttached("pi");
		await broker.ensureAttached("claude");
		sinks.get("claude")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [
				row("claude", "uconv-1", { address: "/Users/x/.claude/projects/app/uconv-1.jsonl" }),
				row("claude", "uconv-2", { address: "/Users/x/.claude/projects/app/uconv-2.jsonl" }),
			],
		});
		expect(broker.resolveConversationEngine("uconv-1")).toBe("claude");
		expect(broker.resolveSessionEngine("/Users/x/.claude/projects/app/uconv-1.jsonl")).toBe("claude");
		expect(broker.resolveSessionEngine("", "uconv-2")).toBe("claude");
		expect(sent.some((m) => m.type === "session_rows")).toBe(true);
		expect(hasLegacySessionsFrame(sent)).toBe(false);
	});

	it("nativeCli 徽标驱动 CLI 覆盖路由；徽标消失后按范围剔除", async () => {
		const { broker, sent, sinks } = setup();
		await broker.ensureAttached("pi");
		sinks.get("pi")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [
				row("pi", "11111111-1111-4111-8111-111111111111", {
					address: "/agent/sessions/proj/cli.jsonl",
					badges: { nativeCliLive: {} as never, nativeCli: {} as never },
				}),
			],
		});
		await broker.routeMessage({ type: "switch_conversation", id: "11111111-1111-4111-8111-111111111111" });
		expect(broker.isCliOverlayActive()).toBe(true);

		sinks.get("pi")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [
				row("pi", "11111111-1111-4111-8111-111111111111", {
					address: "/agent/sessions/proj/cli.jsonl",
				}),
			],
		});
		await broker.routeMessage({ type: "switch_conversation", id: "11111111-1111-4111-8111-111111111111" });
		expect(broker.isCliOverlayActive()).toBe(false);

		sinks.get("pi")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [
				row("pi", "22222222-2222-4222-8222-222222222222", {
					address: "/agent/sessions/proj/cli-2.jsonl",
					badges: { nativeCli: {} as never },
				}),
			],
		});
		await broker.routeMessage({ type: "switch_session", path: "/agent/sessions/proj/cli-2.jsonl" });
		expect(broker.isCliOverlayActive()).toBe(true);
		expect(hasLegacySessionsFrame(sent)).toBe(false);
	});

	it("引擎切换 / CLI overlay 切换重发 session_rows（合并各引擎行，不再带 activeId 旁路）", async () => {
		const { broker, sent, sinks } = setup();
		await broker.ensureAttached("pi");
		await broker.ensureAttached("claude");
		sinks.get("pi")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [row("pi", "p1")],
		});
		sinks.get("claude")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [row("claude", "uconv-1")],
		});
		sent.length = 0;

		await broker.switchActiveEngine("claude", { skipSnapshot: true });
		const switched = sent.filter((m) => m.type === "session_rows").at(-1);
		expect(switched && switched.type === "session_rows" ? switched.project : undefined).toBe("/repo/app");
		expect(switched && switched.type === "session_rows").toBe(true);
		expect(switched && switched.type === "session_rows" ? Object.keys(switched).includes("activeId") : true).toBe(
			false,
		);
		expect(switched && switched.type === "session_rows" ? switched.rows.map((r) => r.key.id).sort() : []).toEqual([
			"p1",
			"uconv-1",
		]);
		expect((sent as { type: string }[]).some((m) => m.type === "conversations")).toBe(false);

		sent.length = 0;
		await broker.routeMessage({ type: "new_cli_chat", config: { preset: "claude" } as never });
		expect(broker.isCliOverlayActive()).toBe(true);
		expect(sent.some((m) => m.type === "session_rows")).toBe(true);
	});

	it("draft_update 按 sessionId 归属路由，且丢弃无归属的 uconv- 延迟草稿", async () => {
		const { broker, sinks } = setup();
		await broker.ensureAttached("pi");
		const claudeCs = await broker.ensureAttached("claude");
		sinks.get("claude")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [row("claude", "uconv-1")],
		});

		await broker.routeMessage({ type: "new_cli_chat", config: { preset: "claude" } as never });

		const routed = await broker.routeMessage({
			type: "draft_update",
			sessionId: "uconv-1",
			text: "hello",
			ts: 1,
		});
		expect(routed.handled).toBe(false);
		expect(routed.targetCs).toBe(claudeCs);

		const dropped = await broker.routeMessage({
			type: "draft_update",
			sessionId: "uconv-orphan",
			text: "stale",
			ts: 2,
		});
		expect(dropped.handled).toBe(true);
		expect(dropped.targetCs).toBeUndefined();
	});
});

describe("MultiEngineBroker · session_rows requestId 透传（显示更多回执）", () => {
	it("引擎携带 requestId 的 session_rows 合并重发时保留 requestId", async () => {
		const { broker, sent, sinks } = setup();
		await broker.ensureAttached("pi");
		sinks.get("pi")!({
			type: "session_rows",
			project: "/repo/app",
			requestId: "req-page-2",
			rows: [row("pi", "sid-1", { address: "/agent/sessions/proj/a.jsonl" })],
		} as never);
		const frame = [...sent].reverse().find((m) => m.type === "session_rows") as { requestId?: string };
		expect(frame.requestId).toBe("req-page-2");
	});
});

describe("open_session_command 维护 cliOverlayActive（#1276）", () => {
	it("agy 席位打开原生 CLI overlay 后再用 open_session_command 切回普通 agy 会话，cliOverlayActive 复位且不再丢弃 agy 快照", async () => {
		const { broker, sent, sinks } = setup();
		await broker.ensureAttached("pi");
		await broker.switchActiveEngine("claude" as EngineId);
		sinks.get("pi")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [
				row("pi", "cli-conv-1", {
					address: "/agent/sessions/proj/cli.jsonl",
					badges: { nativeCliLive: {} as never, nativeCli: {} as never },
				}),
			],
		});
		// 从普通 agy 会话进原生 CLI（session_rows 在 overlay 下照常转发）
		await broker.routeMessage({ type: "switch_conversation", id: "cli-conv-1" });
		expect(broker.isCliOverlayActive()).toBe(true);

		// 再用 open_session_command 切回普通 claude(agy) 会话
		const res = await broker.routeMessage({
			type: "open_session_command",
			key: { engine: "claude" as EngineId, id: "uconv-normal" },
			requestId: "req-back",
		});
		expect(res.handled).toBe(false);
		expect(broker.isCliOverlayActive()).toBe(false);

		sent.length = 0;
		sinks.get("claude")!({
			type: "snapshot",
			state: { conversationId: "uconv-normal", sessionId: "s1", cwd: "/repo/app", messages: [] } as never,
		} as ServerMessage);
		expect(sent.some((m) => m.type === "snapshot")).toBe(true);
	});

	it("普通会话在 overlay 开启时经 open_session_command 切回，补发全量快照请求", async () => {
		const { broker } = setup();
		await broker.ensureAttached("pi");
		await broker.routeMessage({ type: "new_cli_chat", config: { preset: "claude" } as never });
		expect(broker.isCliOverlayActive()).toBe(true);
		await broker.routeMessage({
			type: "open_session_command",
			key: { engine: "pi", id: "normal-pi" },
			requestId: "req-pi-back",
		});
		expect(broker.isCliOverlayActive()).toBe(false);
	});
});
