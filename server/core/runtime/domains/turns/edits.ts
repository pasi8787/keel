import { CoreEngineNotReadyError } from "../../contracts/core-engine-errors.js";
import type { ConversationId } from "../../contracts/ids.js";
import type { ClockPort, TransportPort } from "../../contracts/ports.js";
import type { MessageEditSession } from "../../contracts/turns.js";
import type { Conversation, ConversationRegistry } from "../../kernel/conversation/index.js";
import type { PromptAttachment } from "../../../../../shared/protocol.js";
import {
	discardedScheduleCalls,
	findTurnBaseEntryId,
	isUserMessageEntry,
	lastAssistantFailed,
	messageDeletionTargets,
	resolveEntry,
	undeletedContextEntries,
} from "./entries.js";

const REASK_ENTRY = "pi-web-ui:reask";

const MANUAL_RETRY_TEXT =
	"（系统：用户点击了「重试」。请基于完整上下文重新发起上一次失败的模型请求，继续完成用户的任务。）";

export type ReaskPort = (conv: Conversation, text: string, attachments?: readonly PromptAttachment[]) => Promise<void>;

export interface CancelDiscardedInput {
	sessionFile: string;
	toolCallIds: ReadonlySet<string>;
	commit(): void;
}

export interface TurnsEditDeps {
	registry: ConversationRegistry<Conversation>;
	transport: TransportPort;
	clock: ClockPort;

	editorOf?: (conversationId: ConversationId) => MessageEditSession | undefined;

	reask?: ReaskPort;

	whenIdle?(conversationId: ConversationId): Promise<void>;
	flushSnapshot(): void;

	afterReload?(conversationId: ConversationId): void;

	sessionsChanged?(conversationId: ConversationId): void;

	cancelDiscarded?(input: CancelDiscardedInput): Promise<void>;

	restoreModel?(conversationId: ConversationId, model: unknown): Promise<void>;
}

export interface TurnsEditHandlers {
	editMessage(
		messageId: string,
		text: string,
		attachments?: readonly PromptAttachment[],
		conversationId?: string,
	): Promise<void>;
	reaskFromTool(
		toolCallId: string,
		text: string,
		attachments?: readonly PromptAttachment[],
		conversationId?: string,
	): Promise<void>;
	deleteMessage(messageId: string, conversationId?: string): Promise<void>;
	retryLast(conversationId?: string): Promise<void>;
}

function isTurnInFlight(conv: Conversation, editor: MessageEditSession): boolean {
	return conv.phase === "running" || editor.isStreaming === true;
}

export function createTurnsEditHandlers(options: TurnsEditDeps): TurnsEditHandlers {
	const notice = (level: "info" | "warning" | "error", text: string, textEn: string): void => {
		if (!options.transport.isClosed()) options.transport.send({ type: "notice", level, text, textEn });
	};
	const flush = (): void => options.flushSnapshot();

	const editorPort = (what: string): ((id: ConversationId) => MessageEditSession | undefined) => {
		const resolve = options.editorOf;
		if (!resolve) throw new CoreEngineNotReadyError(what);
		return resolve;
	};
	const reaskPort = (what: string): ReaskPort => {
		const reask = options.reask;
		if (!reask) throw new CoreEngineNotReadyError(what);
		return reask;
	};

	const clearQueues = (editor: MessageEditSession, conv: Conversation): void => {
		editor.clearQueue?.();
		conv.queues.clear();
	};

	const current =
		(conv: Conversation, editor: MessageEditSession, resolve: (id: ConversationId) => MessageEditSession | undefined) =>
		() => {
			const token = editor.sessionToken();
			return options.registry.get(conv.id) === conv && resolve(conv.id)?.sessionToken() === token;
		};

	async function commitReask(
		editor: MessageEditSession,
		entryId: string,
		sessionFile: string | undefined,
	): Promise<void> {
		const baseEntryId = findTurnBaseEntryId((id) => editor.entry(id), entryId);
		const previousLeaf = editor.leafId();
		const commit = (): void => {
			try {
				if (baseEntryId) editor.branch(baseEntryId);
				else editor.resetLeaf();
				editor.appendCustomEntry(REASK_ENTRY, { version: 1 });
			} catch (error) {
				editor.restoreSessionFile(sessionFile);
				if (previousLeaf) editor.branch(previousLeaf);
				else editor.resetLeaf();
				throw error;
			}
		};
		if (options.cancelDiscarded && sessionFile) {
			const toolCallIds = discardedScheduleCalls(editor.branchEntries(), baseEntryId);
			await options.cancelDiscarded({ sessionFile, toolCallIds, commit });
			return;
		}
		commit();
	}

	async function restoreSelection(
		editor: MessageEditSession,
		conv: Conversation,
		model: unknown,
		thinkingLevel: string | null,
	): Promise<void> {
		if (model && options.restoreModel) {
			try {
				await options.restoreModel(conv.id, model);
			} catch {}
		}
		if (thinkingLevel) {
			try {
				editor.setThinkingLevel?.(thinkingLevel);
			} catch {}
		}
	}

	async function runReask(
		resolve: (id: ConversationId) => MessageEditSession | undefined,
		reask: ReaskPort,
		conv: Conversation,
		editor: MessageEditSession,
		messageId: string,
		text: string,
		attachments: readonly PromptAttachment[] | undefined,
	): Promise<void> {
		const visible = undeletedContextEntries(editor.contextEntries());
		const entry = resolveEntry(visible, editor.uiIds(), messageId);
		if (!entry || !isUserMessageEntry(entry)) {
			notice(
				"error",
				"找不到要编辑的消息（可能已被压缩或不在当前分支）",
				"Message to edit not found (may have been compacted or is on another branch)",
			);
			flush();
			return;
		}
		const sessionFile = editor.sessionFile;
		const model = editor.model ?? null;
		const thinkingLevel = editor.thinkingLevel ?? null;
		const stillCurrent = current(conv, editor, resolve);
		try {
			clearQueues(editor, conv);
			if (editor.isStreaming) {
				await editor.abort?.();
				await options.whenIdle?.(conv.id);
			}
			if (!stillCurrent()) return;
			await commitReask(editor, entry.id, sessionFile);
			if (!stillCurrent()) return;
			editor.rebuildMessages();
			await editor.reload();
			if (!stillCurrent()) return;
			options.afterReload?.(conv.id);
			clearQueues(editor, conv);
			await restoreSelection(editor, conv, model, thinkingLevel);
			if (!stillCurrent()) return;
			await reask(conv, text, attachments);
			if (!stillCurrent()) return;
			notice(
				"info",
				"已在当前对话重新提问，后续历史已移除",
				"Re-asked in the same conversation; later history removed",
			);
		} catch (error) {
			notice(
				"error",
				`编辑重问失败：${(error as Error).message}`,
				`Edit-and-reask failed: ${(error as Error).message}`,
			);
		} finally {
			flush();
		}
	}

	async function runDelete(conv: Conversation, editor: MessageEditSession, messageId: string): Promise<void> {
		const sessionFile = editor.sessionFile;
		try {
			if (editor.isStreaming) throw new Error("Stop generation before deleting a message");
			const visible = undeletedContextEntries(editor.contextEntries());
			const entry = resolveEntry(visible, editor.uiIds(), messageId);
			if (!entry) throw new Error("Message not found");
			const ids = messageDeletionTargets(visible, entry.id);
			try {
				for (const id of ids) editor.hideEntry(id);
			} catch (error) {
				editor.restoreSessionFile(sessionFile);
				throw error;
			} finally {
				editor.rebuildMessages();
			}
			options.sessionsChanged?.(conv.id);
		} catch (error) {
			notice(
				"error",
				`删除消息失败：${(error as Error).message}`,
				`Failed to delete message: ${(error as Error).message}`,
			);
		}
		flush();
	}

	async function runRetry(conv: Conversation, editor: MessageEditSession): Promise<void> {
		try {
			if (isTurnInFlight(conv, editor)) {
				notice("info", "对话正在生成中，无需重试", "The conversation is still generating — no need to retry");
				return;
			}
			if (editor.isRetrying?.()) {
				notice("info", "正在自动重试中，稍候即可", "Auto-retry is in progress — please wait");
				return;
			}
			if (!lastAssistantFailed(editor.agentMessages())) {
				notice(
					"info",
					"没有可重试的失败：上一轮没有报错结束",
					"Nothing to retry: the last turn did not end with an error",
				);
				return;
			}
			const at = options.clock.now();
			conv.beginTurn(at);
			try {
				await editor.sendCustomMessage(
					{
						customType: "manual-retry",
						content: [{ type: "text", text: MANUAL_RETRY_TEXT }],
						display: false,
					},
					{ triggerTurn: true },
				);
			} finally {
				if (conv.phase === "running") conv.endTurn(options.clock.now());
			}
		} catch (error) {
			notice("error", `手动重试失败：${(error as Error).message}`, `Manual retry failed: ${(error as Error).message}`);
		} finally {
			flush();
		}
	}

	return {
		editMessage(messageId, text, attachments, conversationId): Promise<void> {
			const resolve = editorPort("editMessage");
			const reask = reaskPort("editMessage");
			const trimmed = text.trim();
			const hasAttachments = Boolean(attachments && attachments.length > 0);
			if (!trimmed && !hasAttachments) {
				notice("warning", "编辑内容为空，已取消", "Edited content is empty — cancelled");
				flush();
				return Promise.resolve();
			}
			const conv = conversationId ? options.registry.get(conversationId) : options.registry.activeConv();
			if (!conv) {
				notice(
					"error",
					"编辑重问失败：Edit conversation is no longer available",
					"Edit-and-reask failed: Edit conversation is no longer available",
				);
				flush();
				return Promise.resolve();
			}
			const editor = resolve(conv.id);
			if (!editor) {
				notice(
					"error",
					"会话编辑器尚未就绪，请稍候或重新打开会话后再编辑",
					"Session editor is not ready yet; please wait or reopen the conversation before editing",
				);
				flush();
				return Promise.resolve();
			}
			return runReask(resolve, reask, conv, editor, messageId, trimmed, attachments);
		},

		async reaskFromTool(toolCallId, text, attachments, conversationId) {
			const resolve = editorPort("reaskFromTool");
			const reask = reaskPort("reaskFromTool");
			const trimmed = text.trim();
			const hasAttachments = Boolean(attachments && attachments.length > 0);
			if (!toolCallId || (!trimmed && !hasAttachments)) {
				notice("warning", "重问内容为空，已取消", "Re-ask content is empty — cancelled");
				flush();
				return;
			}
			const conv = conversationId ? options.registry.get(conversationId) : options.registry.activeConv();
			if (!conv) {
				notice("error", "重新提问失败：对话已不在运行中", "Re-ask failed: conversation is no longer running");
				flush();
				return;
			}
			const editor = resolve(conv.id);
			if (!editor) {
				notice("error", "找不到原提问消息", "Original question message not found");
				flush();
				return;
			}
			const visible = undeletedContextEntries(editor.contextEntries());
			const hostEntry = visible.find(
				(entry) =>
					entry.type === "message" &&
					Array.isArray(entry.message?.content) &&
					(entry.message!.content as Array<{ type?: string; id?: string }>).some(
						(block) => block?.type === "toolCall" && block.id === toolCallId,
					),
			);
			const idx = hostEntry ? visible.findIndex((entry) => entry.id === hostEntry.id) : -1;
			let userEntryId: string | undefined;
			for (let i = idx - 1; i >= 0; i--) {
				if (isUserMessageEntry(visible[i])) {
					userEntryId = visible[i].id;
					break;
				}
			}
			if (!userEntryId) {
				notice(
					"error",
					"找不到这次问卷之前的提问消息（可能已被压缩）",
					"User message before this questionnaire not found (may have been compacted)",
				);
				flush();
				return;
			}
			await runReask(resolve, reask, conv, editor, userEntryId, trimmed, attachments);
		},

		deleteMessage(messageId, conversationId): Promise<void> {
			const resolve = editorPort("deleteMessage");
			const conv = conversationId ? options.registry.get(conversationId) : options.registry.activeConv();
			if (!conv) {
				notice(
					"error",
					"删除消息失败：Conversation is no longer available",
					"Failed to delete message: Conversation is no longer available",
				);
				flush();
				return Promise.resolve();
			}
			const editor = resolve(conv.id);
			if (!editor) {
				notice("error", "删除消息失败：Message not found", "Failed to delete message: Message not found");
				flush();
				return Promise.resolve();
			}
			return runDelete(conv, editor, messageId);
		},

		retryLast(conversationId?: string): Promise<void> {
			const resolve = editorPort("retryLast");
			const conv = conversationId ? options.registry.get(conversationId) : options.registry.activeConv();
			if (!conv) {
				notice(
					"error",
					"手动重试失败：Conversation is no longer available",
					"Manual retry failed: Conversation is no longer available",
				);
				flush();
				return Promise.resolve();
			}
			const editor = resolve(conv.id);
			if (!editor) {
				notice(
					"info",
					"没有可重试的失败：上一轮没有报错结束",
					"Nothing to retry: the last turn did not end with an error",
				);
				flush();
				return Promise.resolve();
			}
			return runRetry(conv, editor);
		},
	};
}
