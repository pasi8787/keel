import { describe, expect, it } from "vitest";
import { Conversation, ConversationRegistry, type ConversationInit } from "../../kernel/conversation/index.js";
import type { TransportPort } from "../../contracts/ports.js";
import type { ComposerDraftsStore } from "../../composer-drafts.js";
import { createConversationStateHandlers } from "./state.js";

function conv(id: string, over: Partial<ConversationInit> = {}): Conversation {
	return new Conversation({
		id,
		clientId: "test-client",
		cwd: "/repo/app",
		kind: "subagent",
		createdAt: 1_000,
		...over,
	});
}

function setup(conversations: Conversation[], sessionIds: Record<string, string> = {}) {
	const registry = new ConversationRegistry<Conversation>();
	for (const c of conversations) registry.add(c);
	const closed: string[] = [];
	const dismissedSubs: string[] = [];
	const sent: unknown[] = [];
	let resends = 0;
	let flushes = 0;
	const handlers = createConversationStateHandlers({
		clientId: "test-client" as never,
		registry,
		transport: {
			isClosed: () => false,
			send: (message: unknown) => sent.push(message),
		} as unknown as TransportPort,
		drafts: {} as ComposerDraftsStore,
		flushSnapshot: () => {
			flushes += 1;
		},
		resendSessionRows: () => {
			resends += 1;
		},
		closeSession: (id) => closed.push(id),
		onSubagentDismissed: (c) => dismissedSubs.push(c.id),
		sessionIdOf: (convId) => sessionIds[convId],
	});
	return { registry, handlers, closed, dismissedSubs, sent, counts: () => ({ resends, flushes }) };
}

describe("createConversationStateHandlers.dismissFinishedSubagents", () => {
	it("摘掉已结束子代理后重发会话行帧（只改了事实，不重扫磁盘）", async () => {
		const parent = conv("c-1", { kind: "user", title: "父对话" });
		const finished = conv("c-2", { parentId: "c-1", title: "子代理" });
		const { registry, handlers, closed, counts } = setup([parent, finished]);

		await handlers.dismissFinishedSubagents("c-1");

		expect(registry.has("c-2")).toBe(false);
		expect(registry.has("c-1")).toBe(true);
		expect(closed).toEqual(["c-2"]);

		expect(counts().resends).toBe(1);
		expect(counts().flushes).toBe(1);
	});

	it("还在跑的子代理不连带关；退役中的（已结束）照样摘掉", async () => {
		const parent = conv("c-1", { kind: "user", title: "父对话" });
		const running = conv("c-2", { parentId: "c-1", title: "跑着的子代理" });
		running.beginTurn(1_000);
		const retiring = conv("c-3", { parentId: "c-1", title: "退役中的子代理" });
		retiring.retire();
		const { registry, handlers } = setup([parent, running, retiring]);

		await handlers.dismissFinishedSubagents("c-1");

		expect(registry.has("c-2")).toBe(true);
		expect(registry.has("c-3")).toBe(false);
	});

	it("侧栏发来的是会话行 id（session id）也要认：不然只会回一句「该对话不存在或已关闭」", async () => {
		const parent = conv("c-1", { kind: "user", title: "父对话" });
		const finished = conv("c-2", { parentId: "c-1", title: "子代理" });
		const parentSessionId = "01a2b3ba-97e3-728c-bf91-3578afee1a9b";
		const { registry, handlers, closed, sent } = setup([parent, finished], { "c-1": parentSessionId });

		await handlers.dismissFinishedSubagents(parentSessionId);

		expect(registry.has("c-2")).toBe(false);
		expect(closed).toEqual(["c-2"]);
		expect(sent).toHaveLength(0);
	});

	it("父对话已关闭时只发 warning，不动任何行也不重发行帧", async () => {
		const { registry, handlers, sent, counts } = setup([conv("c-2", { parentId: "c-gone", title: "子代理" })]);

		await handlers.dismissFinishedSubagents("c-gone");

		expect(registry.has("c-2")).toBe(true);
		expect(counts().resends).toBe(0);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ type: "notice", level: "warning" });
	});
});

describe("持久化与嵌套已结束子代理清理（#1277）", () => {
	it("持久化直属 1 个：点击一次从 1 -> 0，重复点击不再处理同一批", async () => {
		const parent = conv("c-1", { kind: "user", title: "父" });
		const child = conv("c-2", { kind: "child", ephemeral: false, parentId: "c-1", title: "持久化子" });
		const { registry, handlers, closed } = setup([parent, child]);
		await handlers.dismissFinishedSubagents("c-1");
		expect(registry.has("c-2")).toBe(false);
		expect(registry.has("c-1")).toBe(true);
		expect(closed).toEqual(["c-2"]);
		await handlers.dismissFinishedSubagents("c-1");
		expect(closed).toEqual(["c-2"]);
	});

	it("临时 + 持久化各 1 个：一次全部关闭", async () => {
		const parent = conv("c-1", { kind: "user" });
		const t1 = conv("t1", { kind: "subagent", parentId: "c-1" });
		const p1 = conv("p1", { kind: "child", parentId: "c-1" });
		const { registry, handlers } = setup([parent, t1, p1]);
		await handlers.dismissFinishedSubagents("c-1");
		expect(registry.list().map((c) => c.id)).toEqual(["c-1"]);
	});

	it("无 parentId 不做全局清理（防跨席位漏 scope 误伤）", async () => {
		const parent = conv("c-1", { kind: "user" });
		const child = conv("c-2", { kind: "subagent", parentId: "c-1" });
		const { registry, handlers } = setup([parent, child]);
		await handlers.dismissFinishedSubagents();
		expect(registry.has("c-2")).toBe(true);
	});

	it("child 的 parentId 为父 sessionId（UUID）时也能识别并触发 onSubagentDismissed", async () => {
		const parentSid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const parent = conv("c-1", { kind: "user" });
		const child = conv("c-2", { kind: "child", parentId: parentSid });
		const { registry, handlers, closed, dismissedSubs } = setup([parent, child], { "c-1": parentSid });
		await handlers.dismissFinishedSubagents("c-1");
		expect(registry.has("c-2")).toBe(false);
		expect(closed).toEqual(["c-2"]);
		expect(dismissedSubs).toEqual(["c-2"]);
	});
});
