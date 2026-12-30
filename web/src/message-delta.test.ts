import { describe, expect, it } from "vitest";
import {
	applyMessageDelta,
	DELTA_PLACEHOLDER_TYPE,
	type MessageDeltaUiState,
	type MessageDeltaMsg,
} from "./message-delta";

function ui(content: Array<{ type: string; text?: string; thinking?: string }> = []): MessageDeltaUiState {
	return {
		streamingMessage:
			content.length > 0 ? { id: "m1", role: "assistant", content } : { id: "m1", role: "assistant", content: [] },
		stats: { tokens: {} },
	};
}

function delta(
	type: "text_delta" | "thinking_delta",
	text: string,
	contentIndex?: number,
	messageId = "m1",
): MessageDeltaMsg {
	return {
		type: "message_delta",
		conversationId: "c1",
		seq: 1,
		messageId,
		usage: null,
		assistantMessageEvent: { type, delta: text, ...(contentIndex !== undefined ? { contentIndex } : {}) },
	};
}

describe("applyMessageDelta · 精确落位", () => {
	it("按 contentIndex 落位：工具调用之后的新文本不会并回工具之前的文本块", () => {
		let state = ui([{ type: "text", text: "先说的话" }]);
		state = applyMessageDelta(state, delta("text_delta", "（工具之后的）", 2));
		const content = state.streamingMessage!.content;
		expect(content[0]).toEqual({ type: "text", text: "先说的话" });
		expect(content[1]).toEqual({ type: DELTA_PLACEHOLDER_TYPE });
		expect(content[2]).toEqual({ type: "text", text: "（工具之后的）" });
	});

	it("同一 contentIndex 连续追加不会挪动前面的块", () => {
		let state = ui([{ type: "thinking", thinking: "想" }]);
		state = applyMessageDelta(state, delta("text_delta", "A", 1));
		state = applyMessageDelta(state, delta("text_delta", "B", 1));
		expect(state.streamingMessage!.content).toEqual([
			{ type: "thinking", thinking: "想" },
			{ type: "text", text: "AB" },
		]);
	});

	it("thinking 落在工具调用后面时停在后面，不会跑到工具前面", () => {
		let state = ui([{ type: "text", text: "阶段一" }]);
		state = applyMessageDelta(state, delta("thinking_delta", "阶段二的思考", 3));
		const content = state.streamingMessage!.content;
		expect(content[0]).toEqual({ type: "text", text: "阶段一" });
		expect(content[3]).toEqual({ type: "thinking", thinking: "阶段二的思考" });
	});
});

describe("applyMessageDelta · 无 contentIndex 的老路径", () => {
	it("尾部是同类型块时拼接", () => {
		let state = ui([{ type: "text", text: "he" }]);
		state = applyMessageDelta(state, delta("text_delta", "llo"));
		expect(state.streamingMessage!.content).toEqual([{ type: "text", text: "hello" }]);
	});

	it("尾部是别的类型时追加新块，绝不并回更早的同类型块", () => {
		let state = ui([{ type: "text", text: "工具之前" }, { type: "toolCall" }]);
		state = applyMessageDelta(state, delta("text_delta", "工具之后"));
		expect(state.streamingMessage!.content).toEqual([
			{ type: "text", text: "工具之前" },
			{ type: "toolCall" },
			{ type: "text", text: "工具之后" },
		]);
	});
});

describe("applyMessageDelta · 换消息", () => {
	it("messageId 变了才重开一条，同 id 一直累加", () => {
		let state = ui([{ type: "text", text: "上一段" }]);
		state = applyMessageDelta(state, delta("text_delta", "下一段", 0, "m2"));
		expect(state.streamingMessage!.id).toBe("m2");
		expect(state.streamingMessage!.content).toEqual([{ type: "text", text: "下一段" }]);
	});

	it("非文本增量只更新 token 统计，不动内容", () => {
		const before = ui([{ type: "text", text: "稳住" }]);
		const after = applyMessageDelta(before, {
			type: "message_delta",
			conversationId: "c1",
			seq: 2,
			messageId: "m1",
			usage: { input: 1, output: 2, total: 3 },
			assistantMessageEvent: { type: "tool_use_start" },
		});
		expect(after.streamingMessage).toBe(before.streamingMessage);
		expect(after.stats.tokens).toEqual({ input: 1, output: 2, total: 3 });
	});
});
