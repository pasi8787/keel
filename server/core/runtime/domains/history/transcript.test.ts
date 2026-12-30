import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createSessionEditor } from "../../adapters/sdk/session-edits.js";
import { projectSessionMessages } from "../../adapters/sdk/view.js";
import { projectTranscriptText } from "./transcript.js";
import { createTurnsEditHandlers } from "../turns/edits.js";

describe("projectTranscriptText vs 实时投影与编辑器 ID 一致性（#1285）", () => {
	it("含隐藏 system 消息时，历史投影、实时投影与 editor.uiIds() 生成相同的用户消息 ID 并可编辑重问", async () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage({ role: "system", sections: {}, tools: [], timestamp: 100 } as never);
		const key = sm.appendMessage({
			role: "user",
			content: [{ type: "text", text: "/reload" }],
			timestamp: 101,
		} as never);
		sm.appendMessage({ role: "assistant", content: [], stopReason: "aborted", timestamp: 102 } as never);

		const jsonl = [sm.getHeader(), ...sm.getEntries()].map((e) => JSON.stringify(e)).join("\n") + "\n";
		const history = projectTranscriptText(jsonl);
		const host = {
			sessionManager: sm,
			messages: sm.buildSessionProjection().messages,
			clearQueue() {},
			refreshContext() {},
			async reload() {},
		};
		const editor = createSessionEditor(host as never);
		const liveId = projectSessionMessages(host as never).find((m) => m.role === "user")?.id;
		const historyId = history.projection.messages.find((m) => m.role === "user")?.id;

		expect(historyId).toBeDefined();
		expect(historyId).toBe(liveId);
		expect(editor.uiIds().get(key)).toBe(historyId);

		const conv = { id: "test", queues: { clear: vi.fn() } };
		const reask = vi.fn(async () => {});
		const notices: unknown[] = [];
		const handlers = createTurnsEditHandlers({
			registry: { get: () => conv, activeConv: () => conv } as never,
			editorOf: () => editor,
			transport: { isClosed: () => false, send: (n: unknown) => notices.push(n) } as never,
			clock: { now: () => 1 } as never,
			flushSnapshot: () => {},
			reask,
		});

		await handlers.editMessage(historyId!, "hello", undefined, conv.id);
		expect(reask).toHaveBeenCalledTimes(1);
		expect(reask).toHaveBeenCalledWith(conv, "hello", undefined);
		expect(notices[0]).toMatchObject({ type: "notice", level: "info" });
	});
});
