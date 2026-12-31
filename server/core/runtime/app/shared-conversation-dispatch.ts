import type { ClientMessage } from "../../../../shared/protocol.js";
import type { ClientRuntime } from "./client-runtime.js";
import type { SharedViewerRegistry } from "./shared-conversation.js";
import { resolveConversationByRowId } from "../domains/sessions/lookup.js";

export interface SharedDispatchDeps {
	sharedViewers: SharedViewerRegistry;
	runtimes: ReadonlyMap<string, ClientRuntime>;
}

function notice(
	deps: SharedDispatchDeps,
	viewerId: string,
	level: "info" | "warning" | "error",
	text: string,
	textEn: string,
): void {
	deps.sharedViewers.sendFrame(viewerId, { type: "notice", level, text, textEn });
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error ?? "");
}

export function dispatchSharedConversationMessage(
	deps: SharedDispatchDeps,
	viewerId: string,
	msg: ClientMessage,
): boolean {
	const viewer = deps.sharedViewers.entry(viewerId);
	if (!viewer) return false;
	const owner = deps.runtimes.get(viewer.ownerId);
	const conv = owner?.registry.get(viewer.conversationId);
	if (!owner || !conv) return false;
	const rejectReadOnly = (): true => {
		notice(
			deps,
			viewerId,
			"warning",
			"只在只读查看这条对话，不能进行该操作",
			"This is a read-only shared view; that action is not allowed.",
		);
		return true;
	};
	switch (msg.type) {
		case "get_state": {
			deps.sharedViewers.refreshViewer(viewerId, deps.runtimes, { force: msg.rev === undefined });
			return true;
		}
		case "prompt": {
			if (viewer.readOnly) return rejectReadOnly();
			const text = String(msg.text ?? "");
			if (!text.trim() && !(msg.attachments && msg.attachments.length > 0)) return true;

			const handlers = owner.handlers();
			const submit = handlers.submitPromptToConversation;
			if (!submit) {
				notice(
					deps,
					viewerId,
					"warning",
					"当前引擎不支持在共享视图里发送消息",
					"This engine does not support sending messages into a shared view.",
				);
				return true;
			}
			const isSlash = text.trim().startsWith("/") && !(msg.attachments && msg.attachments.length > 0);
			void submit
				.call(handlers, conv.id, {
					text,
					...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
					queue: msg.queue === true,
					...(msg.clientId ? { clientId: msg.clientId } : {}),
					controllerId: viewerId,
					...(isSlash
						? {
								shared: true,
								emit: (frame) => {
									deps.sharedViewers.sendFrame(viewerId, frame);
								},
							}
						: {}),
				})
				.catch((error) => {
					notice(deps, viewerId, "error", `发送失败：${errorText(error)}`, `Failed to send: ${errorText(error)}`);
				});
			return true;
		}
		case "queue_remove": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.removeQueuedFor(conv.id, msg.kind, msg.text, msg.index, msg.id).catch((error) => {
				notice(
					deps,
					viewerId,
					"error",
					`撤回排队消息失败：${errorText(error)}`,
					`Failed to remove queued message: ${errorText(error)}`,
				);
			});
			return true;
		}
		case "dismiss_finished_subagents": {
			if (viewer.readOnly) return rejectReadOnly();
			// 前端菜单传的是行 key.id（sessionId/UUID）或 conv.id；必须与当前共享会话解析到同一 conv，绝不全局回退。
			const requested = typeof msg.parentId === "string" ? msg.parentId.trim() : "";
			const resolved = resolveConversationByRowId(
				owner.registry,
				requested,
				(id) => owner.options.sessions?.get(id)?.sessionId,
			);
			const matchesSharedConv = Boolean(requested && resolved && resolved.id === conv.id);
			if (!matchesSharedConv) {
				notice(
					deps,
					viewerId,
					"warning",
					"清理范围与当前共享会话不匹配，已拒绝操作",
					"Dismiss scope does not match the shared conversation; refused.",
				);
				return true;
			}
			const dismiss = owner.handlers().dismissFinishedSubagents;
			if (!dismiss) {
				notice(deps, viewerId, "error", "当前引擎不支持清理子代理", "This engine cannot dismiss subagents");
				return true;
			}
			// 清理已结束子代理不中断正在运行的父轮（handoff 已处理输入权移交）；只把当前共享会话内部 id 交给持有方执行。
			void dismiss.call(owner.handlers(), conv.id);
			return true;
		}
		case "abort": {
			if (viewer.readOnly) return rejectReadOnly();
			const opened = owner.options.sessions?.get(conv.id);
			if (!opened?.session.abort) {
				notice(deps, viewerId, "warning", "当前没有可中止的运行", "There is no active run to stop.");
				return true;
			}
			void Promise.resolve(opened.session.abort())
				.catch(() => {})
				.finally(() => owner.publisher.request());
			return true;
		}
		case "retry_last": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.handlers().retryLast?.(conv.id);
			return true;
		}
		case "edit_message": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.handlers().editMessage?.(msg.messageId, msg.text, msg.attachments, conv.id);
			return true;
		}
		case "reask_from_tool": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.handlers().reaskFromTool?.(msg.toolCallId, msg.text, msg.attachments, conv.id);
			return true;
		}
		case "delete_message": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.handlers().deleteMessage?.(msg.messageId, conv.id);
			return true;
		}
		case "set_model": {
			if (viewer.readOnly) return rejectReadOnly();

			void owner.handlers().setModel?.(msg.modelId, { conversationId: conv.id, remember: false });
			return true;
		}
		case "set_thinking": {
			if (viewer.readOnly) return rejectReadOnly();
			owner.handlers().setThinking?.(msg.level, conv.id);
			return true;
		}
		case "set_plan_mode": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.handlers().setPlanMode?.(msg.enabled, conv.id);
			return true;
		}
		case "set_delegate_mode": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.handlers().setDelegateMode?.(msg.enabled, conv.id);
			return true;
		}
		case "plan_update":
		case "plan_step_update":
		case "plan_step_delete":
		case "plan_step_add": {
			if (viewer.readOnly) return rejectReadOnly();
			const requested = typeof msg.conversationId === "string" ? msg.conversationId.trim() : "";
			if (requested) {
				const resolved = resolveConversationByRowId(
					owner.registry,
					requested,
					(id) => owner.options.sessions?.get(id)?.sessionId,
				);
				if (!resolved || resolved.id !== conv.id) {
					notice(
						deps,
						viewerId,
						"warning",
						"任务看板操作目标与当前共享会话不匹配，已拒绝操作",
						"Plan board target does not match the shared conversation; refused.",
					);
					return true;
				}
			}
			const handlers = owner.handlers();
			if (msg.type === "plan_update") {
				handlers.updatePlan?.(msg.steps, msg.activeStepId, conv.id, msg.markdown);
			} else if (msg.type === "plan_step_update") {
				handlers.updatePlanStep?.(msg.stepId, msg.patch, conv.id);
			} else if (msg.type === "plan_step_delete") {
				handlers.deletePlanStep?.(msg.stepId, conv.id);
			} else {
				handlers.addPlanStep?.(msg.step, msg.afterStepId, conv.id);
			}
			const nextPlan = owner.snapshotStateFor(conv.id)?.plan ?? null;
			deps.sharedViewers.sendFrame(viewerId, { type: "plan_updated", conversationId: conv.id, plan: nextPlan });
			deps.sharedViewers.refreshViewer(viewerId, deps.runtimes);
			return true;
		}
		case "set_approval_policy": {
			if (viewer.readOnly) return rejectReadOnly();
			owner.handlers().setApprovalPolicy?.({
				conversationId: conv.id,
				allowAll: msg.allowAll,
				categories: msg.categories,
			});
			return true;
		}
		case "rollback_session": {
			if (viewer.readOnly) return rejectReadOnly();
			void owner.handlers().rollbackSession?.(msg.messageId, conv.id, msg.restoreWorkspace);
			return true;
		}
		case "fork_session": {
			if (viewer.readOnly) return rejectReadOnly();
			notice(
				deps,
				viewerId,
				"info",
				"共享视图暂不支持分叉会话——请在原端操作",
				"Forking is not supported from a shared view yet — do it on the original endpoint.",
			);
			return true;
		}
		default:
			return false;
	}
}
