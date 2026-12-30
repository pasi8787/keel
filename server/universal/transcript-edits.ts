import type { PromptAttachment, UiMessage, UiToolCallBlock } from "../../shared/protocol.js";
import type { UniversalConversation } from "./universal-types.js";

export interface TranscriptEditHost {
	activeConversation(): UniversalConversation;
	findConversation(conversationId: string): UniversalConversation | undefined;
	hasActiveTurn(conversationId: string): boolean;
	abortConversation(conversationId: string): Promise<void>;
	notice(level: "info" | "warning" | "error", text: string, textEn: string): void;
	flushSnapshot(): void;

	settleTranscript(conv: UniversalConversation, resetDriver: boolean): Promise<void>;
}

export function messageDeletionTargetsIn(messages: readonly UiMessage[], messageId: string): string[] {
	const index = messages.findIndex((message) => message.id === messageId);
	const target = messages[index];
	if (!target) throw new Error("Message not found");
	const role = target.role;
	if (role !== "user" && role !== "assistant") throw new Error("Message is no longer available for deletion");
	const isAside = (message: UiMessage | undefined): boolean =>
		message?.role === "custom" && message.customType === "file";
	const ids = new Set<string>([target.id]);
	if (role === "user") {
		for (let i = index - 1; i >= 0 && isAside(messages[i]); i--) ids.add(messages[i]!.id);
		for (let i = index + 1; i < messages.length && isAside(messages[i]); i++) ids.add(messages[i]!.id);
	} else {
		const callIds = new Set<string>();
		for (const block of target.content) {
			if (block.type !== "toolCall") continue;
			const id = (block as UiToolCallBlock).id;
			if (typeof id === "string" && id) callIds.add(id);
		}
		for (const message of messages.slice(index + 1)) {
			if (message.role !== "toolResult") continue;
			const toolCallId = message.toolCallId;
			if (toolCallId && callIds.has(toolCallId)) ids.add(message.id);
		}
	}
	return [...ids];
}

export async function deleteUniversalMessage(
	host: TranscriptEditHost,
	messageId: string,
	conversationId?: string,
): Promise<void> {
	const conv = conversationId ? host.findConversation(conversationId) : host.activeConversation();
	const reject = (reason: string): void => {
		host.notice("error", `删除消息失败：${reason}`, `Failed to delete message: ${reason}`);
		host.flushSnapshot();
	};
	if (!conv) return reject("Conversation is no longer available");
	if (host.hasActiveTurn(conv.id)) return reject("Stop generation before deleting a message");
	let ids: string[];
	try {
		ids = messageDeletionTargetsIn(conv.messages, messageId);
	} catch (error) {
		return reject((error as Error).message);
	}
	const drop = new Set(ids);
	conv.messages = conv.messages.filter((message) => !drop.has(message.id));
	await host.settleTranscript(conv, true);
}

export async function reaskUniversalFromTool(
	host: TranscriptEditHost,
	prompt: (text: string, attachments: PromptAttachment[] | undefined, conv: UniversalConversation) => Promise<unknown>,
	toolCallId: string,
	text: string,
	attachments?: PromptAttachment[],
	conversationId?: string,
): Promise<void> {
	const conv = (conversationId ? host.findConversation(conversationId) : undefined) ?? host.activeConversation();
	const trimmed = text.trim();
	if (!conv || !toolCallId || (!trimmed && !attachments?.length)) {
		host.notice("warning", "重问内容为空，已取消", "Re-ask content is empty — cancelled");
		host.flushSnapshot();
		return;
	}
	if (host.hasActiveTurn(conv.id)) await host.abortConversation(conv.id);
	const idx = conv.messages.findIndex((message) =>
		message.content.some((block) => block.type === "toolCall" && (block as { id?: string }).id === toolCallId),
	);
	let userIdx = -1;
	for (let i = idx - 1; i >= 0; i--) {
		if (conv.messages[i]?.role === "user") {
			userIdx = i;
			break;
		}
	}
	if (userIdx < 0) {
		host.notice("error", "找不到这次问卷之前的提问消息", "User message before this questionnaire not found");
		host.flushSnapshot();
		return;
	}
	conv.messages = conv.messages.slice(0, userIdx);
	conv.driverSessionId = undefined;
	await host.settleTranscript(conv, true);
	host.flushSnapshot();
	await prompt(trimmed, attachments, conv);
}

export async function rollbackUniversalSession(
	host: TranscriptEditHost,
	messageId: string,
	conversationId?: string,
): Promise<void> {
	const targetConv = (conversationId ? host.findConversation(conversationId) : undefined) ?? host.activeConversation();
	if (host.hasActiveTurn(targetConv.id)) await host.abortConversation(targetConv.id);
	const idx = targetConv.messages.findIndex((message) => message.id === messageId);
	if (idx < 0) {
		host.notice("error", "找不到指定的回滚目标消息", "Rollback target message not found");
		host.flushSnapshot();
		return;
	}
	targetConv.messages = targetConv.messages.slice(0, idx);
	await host.settleTranscript(targetConv, true);
	host.notice("info", "已回滚到指定历史位置", "Rolled back to message");
}
