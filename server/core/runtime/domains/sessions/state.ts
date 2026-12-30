import { isRunKind } from "../../kernel/conversation/kind.js";
import type { ClientId } from "../../contracts/ids.js";
import type { Conversation } from "../../kernel/conversation/index.js";
import type { ConversationRegistry } from "../../kernel/conversation/index.js";
import type { TransportPort } from "../../contracts/ports.js";
import { removeQueuedByIndexOrText } from "../../../../../shared/queue-utils.js";
import { ComposerDraftsStore } from "../../composer-drafts.js";
import type { QueuedPromptAttachment } from "../../../../../shared/protocol-attachments.js";
import { resolveConversationByRowId } from "./lookup.js";

interface QueueSession {
	clearQueue(): { steering: string[]; followUp: string[] };
	steer(text: string): Promise<void>;
	followUp(text: string): Promise<void>;
}

export interface ConversationStateOptions {
	clientId: ClientId;
	registry: ConversationRegistry<Conversation>;
	transport: TransportPort;

	drafts: ComposerDraftsStore;

	flushSnapshot(): void;

	removeQueued?(kind: "steer" | "followUp", text: string, index?: number, id?: string): Promise<void>;

	resendSessionRows?(): void;
	closeSession?(conversationId: string): void;

	sessionOf?(conversationId: string): QueueSession | undefined;

	sessionIdOf?(conversationId: string): string | undefined;
}

export interface ConversationStateHandlers {
	removeQueued(kind: "steer" | "followUp", text: string, index?: number, id?: string): Promise<void>;
	saveDraft(sessionId: string, text: string, ts: number, attachments?: QueuedPromptAttachment[]): Promise<void>;
	dismissFinishedSubagents(parentId?: string): Promise<void>;
}

export function createConversationStateHandlers(options: ConversationStateOptions): ConversationStateHandlers {
	const notice = (level: "info" | "warning" | "error", text: string, textEn: string): void => {
		if (options.transport.isClosed()) return;
		options.transport.send({ type: "notice", level, text, textEn });
	};
	return {
		async removeQueued(kind, text, index, id): Promise<void> {
			if (options.removeQueued) {
				await options.removeQueued(kind, text, index, id);
				options.flushSnapshot();
				return;
			}
			const conv = options.registry.activeConv();
			if (!conv) throw new Error("Queue conversation is no longer available");
			const session = options.sessionOf?.(conv.id);
			if (!session) {
				conv.queues.remove(kind, { id, text, index });
				options.flushSnapshot();
				return;
			}

			const cleared = session.clearQueue();
			const steering = [...cleared.steering];
			const followUp = [...cleared.followUp];
			const target = kind === "steer" ? steering : followUp;
			const kept = removeQueuedByIndexOrText(target, text, index);
			const removed = kept.length !== target.length;
			const keptSteering = kind === "steer" ? kept : steering;
			const keptFollowUp = kind === "followUp" ? kept : followUp;
			try {
				for (const entry of keptSteering) await session.steer(entry);
				for (const entry of keptFollowUp) await session.followUp(entry);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				notice("error", `重新入队插队消息失败：${message}`, `Failed to re-queue steering messages: ${message}`);
			}
			if (!removed) {
				notice(
					"info",
					"这条消息已经发出，无法撤回。",
					"This message has already been delivered and can no longer be withdrawn.",
				);
			}
			options.flushSnapshot();
		},

		async saveDraft(sessionId, text, ts, attachments): Promise<void> {
			if (!sessionId) return;
			try {
				await options.drafts.save(sessionId, text, ts, attachments);
			} catch {
				notice(
					"error",
					"草稿保存失败，请保留输入内容并检查磁盘空间和文件权限。",
					"Draft could not be saved. Keep your input and check disk space and file permissions.",
				);
			}
		},

		async dismissFinishedSubagents(parentId?: string): Promise<void> {
			const raw = parentId?.trim();
			if (!raw) {
				notice(
					"warning",
					"请指定要清理子代理的父对话",
					"Specify a parent conversation to dismiss its finished subagents",
				);
				return;
			}
			const parent = resolveConversationByRowId(options.registry, raw, options.sessionIdOf);
			if (!parent) {
				notice("warning", "该对话不存在或已关闭", "This conversation does not exist or is already closed");
				return;
			}
			const root = parent.id;
			const byId = new Map(options.registry.list().map((c) => [c.id, c]));
			const inScope = (c: typeof byId extends Map<string, infer V> ? V : never): boolean => {
				let cur = c.meta.parentId ? byId.get(c.meta.parentId) : undefined;
				const seen = new Set<string>();
				while (cur && !seen.has(cur.id)) {
					if (cur.id === root) return true;
					seen.add(cur.id);
					cur = cur.meta.parentId ? byId.get(cur.meta.parentId) : undefined;
				}
				return false;
			};
			const closedIds = new Set<string>();
			for (const conv of [...options.registry.list()]) {
				if (!isRunKind(conv.meta.kind)) continue;
				if (conv.phase === "running") continue;
				if (!inScope(conv)) continue;
				// 若某已结束后代下面还有正在运行的子代理，保留该祖先容器，避免运行中子行失去父链。
				const hasRunningDescendant = options.registry.list().some((other) => {
					if (other.phase !== "running" || !isRunKind(other.meta.kind)) return false;
					let cur = other.meta.parentId ? byId.get(other.meta.parentId) : undefined;
					const seen = new Set<string>();
					while (cur && !seen.has(cur.id)) {
						if (cur.id === conv.id) return true;
						seen.add(cur.id);
						cur = cur.meta.parentId ? byId.get(cur.meta.parentId) : undefined;
					}
					return false;
				});
				if (hasRunningDescendant) continue;
				closedIds.add(conv.id);
			}
			for (const conv of [...options.registry.list()]) {
				if (!closedIds.has(conv.id)) continue;
				conv.retire();
				conv.finishRetire();
				options.registry.remove(conv.id);
				options.closeSession?.(conv.id);
			}
			options.resendSessionRows?.();
			options.flushSnapshot();
		},
	};
}
