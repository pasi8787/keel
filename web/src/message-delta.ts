interface DeltaTextBlock {
	type: "text";
	text?: string;
}
interface DeltaThinkingBlock {
	type: "thinking";
	thinking?: string;
}
type DeltaContentBlock = DeltaTextBlock | DeltaThinkingBlock | { type: string };

export interface MessageDeltaUiState {
	streamingMessage?: { id: string; role?: string; content: DeltaContentBlock[] } | null;
	stats: { tokens: object };
}

export interface MessageDeltaMsg {
	type: "message_delta";
	conversationId: string;
	seq: number;
	messageId: string;
	usage: { input: number; output: number; total: number } | null;
	assistantMessageEvent: { type: string; contentIndex?: number; delta?: string };
}

export const DELTA_PLACEHOLDER_TYPE = "pending";

function isTextBlock(block: DeltaContentBlock | undefined): block is DeltaTextBlock {
	return block?.type === "text";
}

function isThinkingBlock(block: DeltaContentBlock | undefined): block is DeltaThinkingBlock {
	return block?.type === "thinking";
}

/**
 * 把一段增量文本并进第 `index` 块。
 *
 * - `index` 由服务端给出真实下标（`contentIndex`），落位绝对精确：中间缺的位先占坑，
 *   等快照把 toolCall 之类填上，绝不往前挪、绝不改写别的块。
 * - 没有 `contentIndex` 的老路径：只在「尾部恰好是同类型块」时拼接，否则追加新块，
 *   永不把工具调用之后的新文本并回工具之前的旧文本块（那正是「思考和工具跳来跳去」的来源）。
 */
function appendAt(
	content: DeltaContentBlock[],
	blockType: "text" | "thinking",
	deltaText: string,
	index: number | undefined,
): DeltaContentBlock[] {
	const next = [...content];
	if (index !== undefined && Number.isInteger(index) && index >= 0) {
		while (next.length <= index) next.push({ type: DELTA_PLACEHOLDER_TYPE });
		const cur = next[index];
		if (blockType === "thinking") {
			const prevText = isThinkingBlock(cur) ? (cur.thinking ?? "") : "";
			next[index] = { type: "thinking", thinking: prevText + deltaText };
		} else {
			const prevText = isTextBlock(cur) ? (cur.text ?? "") : "";
			next[index] = { type: "text", text: prevText + deltaText };
		}
		return next;
	}
	const last = next.length > 0 ? next[next.length - 1] : undefined;
	if (blockType === "thinking" && isThinkingBlock(last)) {
		next[next.length - 1] = { type: "thinking", thinking: (last.thinking ?? "") + deltaText };
		return next;
	}
	if (blockType === "text" && isTextBlock(last)) {
		next[next.length - 1] = { type: "text", text: (last.text ?? "") + deltaText };
		return next;
	}
	next.push(blockType === "thinking" ? { type: "thinking", thinking: deltaText } : { type: "text", text: deltaText });
	return next;
}

export function applyMessageDelta<S extends MessageDeltaUiState>(ui: S, msg: MessageDeltaMsg): S {
	const ame = msg.assistantMessageEvent;
	const prevTokens = ui.stats.tokens as Record<string, number>;
	const tokens = msg.usage !== null ? { ...prevTokens, ...msg.usage } : prevTokens;
	const stats = tokens === prevTokens ? ui.stats : { ...ui.stats, tokens };
	if (ame.type !== "text_delta" && ame.type !== "thinking_delta") {
		return stats === ui.stats ? ui : { ...ui, stats };
	}
	const deltaText = ame.delta ?? "";
	if (!deltaText) return stats === ui.stats ? ui : { ...ui, stats };

	const prev = ui.streamingMessage ?? null;
	const sameMessage = !!prev && prev.id === msg.messageId;
	const base: { id: string; role: string; content: DeltaContentBlock[] } =
		sameMessage && prev
			? { ...prev, role: prev.role ?? "assistant" }
			: { id: msg.messageId, role: "assistant", content: [] };
	const blockType = ame.type === "thinking_delta" ? "thinking" : "text";
	const content = appendAt(base.content, blockType, deltaText, ame.contentIndex);
	return { ...ui, stats, streamingMessage: { ...base, id: msg.messageId, role: "assistant", content } } as S;
}
