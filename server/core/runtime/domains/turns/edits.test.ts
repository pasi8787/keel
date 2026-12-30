import { describe, expect, it, vi } from "vitest";
import { createTurnsEditHandlers } from "./edits.js";
import type { TurnEntry } from "../../contracts/turns.js";

function entry(id: string, role: string, content: unknown, parentId: string | null): TurnEntry {
	return {
		id,
		type: "message",
		parentId,
		timestamp: "2026-01-01T00:00:00Z",
		message: { role, content },
	} as unknown as TurnEntry;
}

describe("createTurnsEditHandlers.reaskFromTool", () => {
	it("从问卷 toolCall 定位此前最近一条 user 提问，截断到它的父节点并用新文本重问", async () => {
		const entries = [
			entry("e-root", "user", "更早的话", null),
			entry("e-parent", "custom_message", "附件卡", "e-root"),
			entry("e-ask", "user", "原始问题", "e-parent"),
			entry(
				"e-assistant",
				"assistant",
				[{ type: "toolCall", id: "tc-q1", name: "ask_user_question", argumentsText: "{}" }],
				"e-ask",
			),
			entry("e-result", "toolResult", "答案", "e-assistant"),
			entry("e-later", "user", "后续追问", "e-result"),
		];
		const branches: (string | null)[] = [];
		let currentParent: string | null = "e-later";
		const editor = {
			sessionFile: "/tmp/s.jsonl",
			model: null,
			thinkingLevel: null,
			isStreaming: false,
			sessionToken: () => "tok",
			uiIds: () => new Map<string, string>(),
			contextEntries: () => entries,
			branchEntries: () => entries,
			entry: (id: string) => entries.find((e) => e.id === id),
			leafId: () => currentParent,
			branch: (id: string) => {
				currentParent = id;
				branches.push(id);
			},
			resetLeaf: () => {
				currentParent = null;
				branches.push(null);
			},
			appendCustomEntry: vi.fn(),
			restoreSessionFile: vi.fn(),
			rebuildMessages: vi.fn(),
			reload: vi.fn(async () => {}),
			clearQueue: vi.fn(),
		};
		const reask = vi.fn(async (..._args: unknown[]) => {});
		const handlers = createTurnsEditHandlers({
			registry: { activeConv: () => conv, get: (id: string) => (id === conv.id ? conv : undefined) } as never,
			transport: { isClosed: () => false, send: vi.fn() } as never,
			clock: { now: () => 1 } as never,
			editorOf: () => editor as never,
			reask,
			flushSnapshot: () => {},
		});

		await handlers.reaskFromTool("tc-q1", "改成新提问", undefined, "c1");
		// e-parent 是 custom_message（非 conversation turn entry），因此 base 沿父链跳到 e-root
		expect(branches).toEqual(["e-root"]);
		expect(reask).toHaveBeenCalledTimes(1);
		expect(reask.mock.calls[0]?.[1]).toBe("改成新提问");
	});

	it("找不到问卷或之前没有 user 消息时不重问并给出错误提示", async () => {
		const entries = [entry("e-ask", "assistant", [{ type: "toolCall", id: "tc-x" }], null)];
		const editor = {
			sessionFile: undefined,
			uiIds: () => new Map<string, string>(),
			contextEntries: () => entries,
			branchEntries: () => entries,
			entry: (id: string) => entries.find((e) => e.id === id),
		};
		const reask = vi.fn(async (..._args: unknown[]) => {});
		const send = vi.fn();
		const handlers = createTurnsEditHandlers({
			registry: { activeConv: () => conv, get: () => conv } as never,
			transport: { isClosed: () => false, send } as never,
			clock: { now: () => 1 } as never,
			editorOf: () => editor as never,
			reask,
			flushSnapshot: () => {},
		});

		await handlers.reaskFromTool("missing", "新提问", undefined, "c1");
		expect(reask).not.toHaveBeenCalled();
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "notice", level: "error" }));
	});

	it("未取得编辑器时 editMessage 给出就绪诊断而非误报找不到消息（#1285）", async () => {
		const send = vi.fn();
		const reask = vi.fn(async (..._args: unknown[]) => {});
		const handlers = createTurnsEditHandlers({
			registry: { activeConv: () => conv, get: () => conv } as never,
			transport: { isClosed: () => false, send } as never,
			clock: { now: () => 1 } as never,
			editorOf: () => undefined,
			reask,
			flushSnapshot: () => {},
		});
		await handlers.editMessage("u-101-1", "新提问", undefined, "c1");
		expect(reask).not.toHaveBeenCalled();
		expect(send).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "notice",
				level: "error",
				text: expect.stringContaining("编辑器尚未就绪"),
			}),
		);
	});
});

const conv = { id: "c1", phase: "idle", queues: { clear: vi.fn() } };
