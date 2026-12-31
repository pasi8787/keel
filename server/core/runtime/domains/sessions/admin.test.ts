import { describe, expect, it } from "vitest";
import { Conversation, ConversationRegistry, type ConversationInit } from "../../kernel/conversation/index.js";
import type { ConversationId } from "../../contracts/ids.js";
import { dismissConversation } from "./admin.js";

function conv(id: string, over: Partial<ConversationInit> = {}): Conversation {
	return new Conversation({ id, clientId: "test-client", cwd: "/repo/app", kind: "user", createdAt: 1_000, ...over });
}

function setup() {
	const registry = new ConversationRegistry<Conversation>();
	const parent = conv("c-1", { title: "父对话" });
	const running = conv("c-2", { kind: "subagent", parentId: "c-1", title: "跑着的子代理" });
	running.beginTurn(1_000);
	const finished = conv("c-3", { kind: "subagent", parentId: "c-1", title: "跑完的子代理" });
	const closed: string[] = [];
	for (const c of [parent, running, finished]) registry.add(c);
	const dismiss = (over: { withFinishedSubagents?: boolean; closeAllSubagents?: boolean } = {}) =>
		dismissConversation({
			registry,
			now: () => 2_000,
			conversationId: "c-1" as ConversationId,
			closeSession: (id) => closed.push(id),
			...over,
		});
	return { registry, closed, dismiss };
}

describe("dismissConversation", () => {
	it("不连带子代理时只关主对话，子代理留在注册表", async () => {
		const { registry, closed, dismiss } = setup();
		const result = await dismiss();
		expect(result).toEqual({ dismissed: true, closedSubagents: [] });
		expect(registry.has("c-1" as ConversationId)).toBe(false);
		expect(registry.has("c-2" as ConversationId)).toBe(true);
		expect(registry.has("c-3" as ConversationId)).toBe(true);
		expect(closed).toEqual(["c-1"]);
	});

	it("withFinishedSubagents 只关跑完的，还在跑的不动", async () => {
		const { registry, closed, dismiss } = setup();
		const result = await dismiss({ withFinishedSubagents: true });
		expect(result.closedSubagents).toEqual(["c-3"]);
		expect(registry.has("c-2" as ConversationId)).toBe(true);
		expect(closed).toEqual(["c-3", "c-1"]);
	});

	it("closeAllSubagents（force）连运行中的子代理一起摘掉", async () => {
		const { registry, closed, dismiss } = setup();
		const result = await dismiss({ closeAllSubagents: true });
		expect([...result.closedSubagents].sort()).toEqual(["c-2", "c-3"]);
		expect(registry.has("c-2" as ConversationId)).toBe(false);
		expect(registry.has("c-3" as ConversationId)).toBe(false);
		expect(registry.has("c-1" as ConversationId)).toBe(false);
		expect([...closed].sort()).toEqual(["c-1", "c-2", "c-3"]);
	});

	it("持久化 child 与多层嵌套子代理（含 sessionId 形式的 parentId）在 force 下也会全部关闭并通知", async () => {
		const registry = new ConversationRegistry<Conversation>();
		const parentSid = "11111111-1111-4111-8111-111111111111";
		const parent = conv("c-1", { title: "父对话" });
		const child = conv("c-child", { kind: "child", parentId: parentSid, title: "持久化子代理" });
		const grandChild = conv("c-grand", { kind: "child", parentId: "c-child", title: "孙子代理" });
		child.beginTurn(1_000);
		for (const c of [parent, child, grandChild]) registry.add(c);
		const dismissedSubs: string[] = [];
		const closed: string[] = [];
		const result = await dismissConversation({
			registry,
			now: () => 2_000,
			conversationId: "c-1" as ConversationId,
			closeAllSubagents: true,
			sessionIdOf: (id) => (id === "c-1" ? parentSid : undefined),
			closeSession: (id) => closed.push(id),
			onSubagentDismissed: (c) => dismissedSubs.push(c.id),
		});
		expect(result.dismissed).toBe(true);
		expect([...result.closedSubagents].sort()).toEqual(["c-child", "c-grand"]);
		expect([...dismissedSubs].sort()).toEqual(["c-child", "c-grand"]);
		expect(registry.list()).toEqual([]);
		expect([...closed].sort()).toEqual(["c-1", "c-child", "c-grand"]);
	});
});
