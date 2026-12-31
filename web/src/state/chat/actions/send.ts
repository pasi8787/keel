import type { Dispatch, MutableRefObject } from "react";
import type { AppSendContext } from "../../../app-globals";
import { notifySessionSwitch } from "../../../composer-bridge";
import { recordUserPrompt } from "../../../conversation-order";
import type { QuestionSource } from "../../../pending-question";
import { attachIntentCwd, noteSent, type PendingCwd } from "../../../pending-workspace";
import { clearConversationUnread } from "../../../unread-conversations";
import { normalizeSessionPathKey } from "../session-cache";
import { rowAddress, rowId } from "../../../features/sidebar/session-row-view";
import { conversationOrderTargets, findSessionRow } from "../../../features/sidebar/session-rows-split";
import type { ClientMessage } from "../../../types";
import type { NavigationOps } from "../navigation-ops/ops";
import { markProjectRemoved, unmarkProjectRemoved } from "../project-removal";
import type { Action, ChatState } from "../types";

const WS_OPEN = typeof WebSocket !== "undefined" && WebSocket.OPEN !== undefined ? WebSocket.OPEN : 1;
export const isWsOpen = (ws?: WebSocket | null): ws is WebSocket => Boolean(ws && ws.readyState === WS_OPEN);

export interface SendMessageDeps {
	wsRef: MutableRefObject<WebSocket | null>;
	chatApi: MutableRefObject<{ chat: ChatState }>;
	pendingCwdRef: MutableRefObject<PendingCwd>;
	pendingNewChatPromoteRef: MutableRefObject<{ prevConvId?: string } | null>;
	answeredQuestionsRef: MutableRefObject<Set<string>>;
	questionSourceRef: MutableRefObject<QuestionSource>;

	ops: NavigationOps;
	dispatch: Dispatch<Action>;
}

function baselineOf(state: ChatState["state"]): {
	conversationId?: string;
	sessionId?: string;
	sessionFile?: string;
	cwd?: string;
} {
	return {
		...(state?.conversationId ? { conversationId: state.conversationId } : {}),
		...(state?.sessionId ? { sessionId: state.sessionId } : {}),
		...(state?.sessionFile ? { sessionFile: state.sessionFile } : {}),
		...(state?.cwd ? { cwd: state.cwd } : {}),
	};
}

export function sendClientMessage(deps: SendMessageDeps, msg: ClientMessage, context?: AppSendContext): boolean {
	const {
		wsRef,
		chatApi,
		pendingCwdRef,
		pendingNewChatPromoteRef,
		answeredQuestionsRef,
		questionSourceRef,
		ops,
		dispatch,
	} = deps;
	const ws = wsRef.current;
	if (!isWsOpen(ws)) {
		return false;
	}
	const currentChat = chatApi.current.chat;
	if (
		(msg.type === "terminal_input" ||
			msg.type === "terminal_resize" ||
			msg.type === "terminal_kill" ||
			msg.type === "rename_terminal" ||
			msg.type === "terminal_attach") &&
		!msg.ownerKind
	) {
		msg = { ...msg, ownerKind: "client" };
	}
	const curState = currentChat.state;
	pendingCwdRef.current = noteSent(pendingCwdRef.current, msg);
	msg = attachIntentCwd(msg, pendingCwdRef.current, curState?.cwd);
	if (
		msg.type === "load_earlier_messages" &&
		curState &&
		(!msg.conversationId || msg.conversationId === curState.conversationId)
	) {
		msg = {
			...msg,
			conversationId: curState.conversationId,
			historyGeneration: msg.historyGeneration ?? curState.historyGeneration,
			beforeId: msg.beforeId ?? curState.messages[0]?.id,
			before: msg.before ?? curState.historyStart,
		};
	}

	if (
		msg.type === "new_chat" ||
		msg.type === "new_cli_chat" ||
		(msg.type === "open_bot_chat" && msg.botId) ||
		(msg.type === "switch_session" && (msg.path || msg.sessionId)) ||
		((msg.type === "switch_conversation" ||
			msg.type === "open_shared_conversation" ||
			msg.type === "take_over_conversation") &&
			msg.id) ||
		msg.type === "open_scheduled_conversation" ||
		msg.type === "open_session_command"
	) {
		notifySessionSwitch();
	}
	if ((msg.type === "delete_session" || msg.type === "trash_session") && msg.path) {
		clearConversationUnread(msg.path);
		dispatch({ type: "optimistic_delete_session", path: msg.path });
	}
	if (msg.type === "delete_project_sessions" && msg.path) {
		const targetKey = normalizeSessionPathKey(msg.path);
		const cleared = new Set<string>();
		for (const frame of Object.values(currentChat.sessionRows ?? {})) {
			for (const row of frame.rows) {
				if (normalizeSessionPathKey(row.project) !== targetKey) continue;
				const key = rowAddress(row);
				if (cleared.has(key)) continue;
				cleared.add(key);
				clearConversationUnread(key);
			}
		}
		dispatch({ type: "optimistic_delete_project_sessions", cwd: msg.path });
	}
	if (msg.type === "session_command" && msg.op === "delete") {
		if (msg.key.engine === "pi" || msg.key.id) {
			dispatch({ type: "optimistic_delete_session", path: msg.key.id });
		}
	}
	if (msg.type === "open_session_command") {
		const inFlight = ops.active;
		const alreadyHeading =
			inFlight?.kind === "open_session" &&
			"requestId" in inFlight &&
			(inFlight as { targetKey?: unknown }).targetKey !== undefined &&
			inFlight.requestId === msg.requestId &&
			JSON.stringify((inFlight as { targetKey?: unknown }).targetKey) === JSON.stringify(msg.key);
		if (!alreadyHeading) {
			ops.start({
				kind: "open_session",
				target: msg.key.id,
				requestId: msg.requestId,
				targetKey: msg.key,
				baseline: baselineOf(curState),
			});
		}
	}
	if (msg.type === "remove_project" || msg.type === "destroy_sandbox") {
		if ("path" in msg && typeof msg.path === "string" && msg.path) {
			markProjectRemoved(msg.path);
		}
	} else if (msg.type === "set_cwd" && msg.path) {
		unmarkProjectRemoved(msg.path);
		const cur = (curState?.cwd ?? "")
			.trim()
			.replace(/[\\/]+$/, "")
			.toLowerCase();
		const tgt = msg.path
			.trim()
			.replace(/[\\/]+$/, "")
			.toLowerCase();
		if (tgt && tgt !== cur) {
			ops.start({
				kind: "cwd",
				target: msg.path,
				baseline: baselineOf(curState),
				retry: () => void sendClientMessage(deps, msg),
			});
		}
	} else if (msg.type === "switch_session" && (msg.path || msg.sessionId)) {
		const norm = (s?: string) => (s ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
		const cur = norm(curState?.sessionFile);
		const curSid = norm(curState?.sessionId);
		const curCid = norm(curState?.conversationId);
		const tgt = norm(msg.path || msg.sessionId);
		const matchesCurrent =
			tgt === cur ||
			tgt === curSid ||
			tgt === curCid ||
			(curSid && (curSid.includes(tgt) || tgt.includes(curSid))) ||
			(cur && (cur.includes(tgt) || tgt.includes(cur)));

		const inFlight = ops.active;
		const headingThere = inFlight?.kind === "session" && norm(inFlight.target) === tgt;

		const stateIsStale =
			Boolean(inFlight) &&
			!headingThere &&
			(inFlight?.kind === "new_chat" || inFlight?.kind === "session" || inFlight?.kind === "conversation");
		if (tgt && !headingThere && (!matchesCurrent || stateIsStale)) {
			const cachedHit = Object.values(currentChat.cachedStates ?? {}).find((c) => {
				const f = norm(c.sessionFile);
				const sid = norm(c.sessionId);
				const cid = norm(c.conversationId);
				return (
					tgt === f ||
					tgt === sid ||
					tgt === cid ||
					(sid && (sid.includes(tgt) || tgt.includes(sid))) ||
					(f && (f.includes(tgt) || tgt.includes(f)))
				);
			});
			if (cachedHit) {
				dispatch({ type: "switch_cached_state", conversationId: cachedHit.conversationId });
			} else {
				ops.start({
					kind: "session",
					target: msg.path || msg.sessionId || "",
					baseline: baselineOf(curState),
					retry: () => void sendClientMessage(deps, msg),
				});
			}
		}
	} else if (msg.type === "new_chat" || msg.type === "new_cli_chat") {
		if (msg.cwd) unmarkProjectRemoved(msg.cwd);
		pendingNewChatPromoteRef.current = { prevConvId: curState?.conversationId };
		if (
			curState &&
			(msg.type === "new_cli_chat" || curState.nativeCli || curState.messages.length > 0 || curState.isStreaming)
		) {
			ops.start({
				kind: "new_chat",

				target: "",
				baseline: baselineOf(curState),
				retry: () => void sendClientMessage(deps, msg),
			});
		}
	} else if (msg.type === "switch_conversation" && msg.id) {
		const inFlight = ops.active;
		const headingThere = inFlight?.kind === "conversation" && inFlight.target === msg.id;
		const stateIsStale =
			Boolean(inFlight) &&
			!headingThere &&
			(inFlight?.kind === "new_chat" || inFlight?.kind === "session" || inFlight?.kind === "conversation");
		if (curState && !headingThere && (msg.id !== curState.conversationId || stateIsStale)) {
			if (currentChat.cachedStates?.[msg.id]) {
				dispatch({ type: "switch_cached_state", conversationId: msg.id });
			} else {
				ops.start({
					kind: "conversation",
					target: msg.id,
					baseline: baselineOf(curState),
					retry: () => void sendClientMessage(deps, msg),
				});
			}
		}
	} else if (msg.type === "make_dir" && msg.setAsCwd && msg.path) {
		unmarkProjectRemoved(msg.path);
	}
	if (isWsOpen(ws)) {
		if (msg.type === "check_updates_all" && msg.force === true) {
			dispatch({ type: "updates_check_started" });
		}
		if (msg.type === "check_plugin_updates") {
			dispatch({ type: "plugin_updates_check_started" });
		}
		if (msg.type === "edit_message" && curState?.conversationId) {
			dispatch({ type: "reask_start", conversationId: curState.conversationId });
		}
		const promptClientId =
			msg.type === "prompt"
				? msg.clientId ||
					(typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
						? crypto.randomUUID()
						: `cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
				: undefined;
		const wireMsg = msg.type === "prompt" && promptClientId ? { ...msg, clientId: promptClientId } : msg;
		ws.send(JSON.stringify(wireMsg));
		if (msg.type === "prompt") {
			if (context?.userInitiated && (msg.text.trim() || msg.attachments?.length)) {
				const targetId = msg.targetConversationId || curState?.conversationId;
				const orderTargets = conversationOrderTargets(currentChat.sessionRows);
				const target = findSessionRow(currentChat.sessionRows, targetId);
				if (target) {
					recordUserPrompt(
						{
							engine: currentChat.engine,
							cwd: target.project,
							conversationId: rowId(target),
							sessionId: target.key.id,
							...(target.address ? { sessionFile: target.address } : {}),
						},
						orderTargets,
					);
				} else if (curState && targetId === curState.conversationId) {
					recordUserPrompt({ ...curState, engine: currentChat.engine }, orderTargets);
				}
			}
			dispatch({
				type: "optimistic_queue_add",
				text: msg.text,
				attachments: msg.attachments,
				queue: msg.queue,
				...(msg.interrupt === true ? { interrupt: true } : {}),
				clientId: promptClientId,
			});
			dispatch({
				type: "optimistic_prompt_echo",
				text: msg.text,
				attachments: msg.attachments,
				clientId: promptClientId,
			});
		} else if (msg.type === "terminal_cli_paste") {
			if (msg.data?.trim() || msg.attachments?.length) {
				const targetId = msg.conversationId || curState?.conversationId;
				const orderTargets = conversationOrderTargets(currentChat.sessionRows);
				const target = findSessionRow(currentChat.sessionRows, targetId);
				if (target) {
					recordUserPrompt(
						{
							engine: currentChat.engine,
							cwd: target.project,
							conversationId: rowId(target),
							sessionId: target.key.id,
							...(target.address ? { sessionFile: target.address } : {}),
						},
						orderTargets,
					);
				} else if (curState && targetId === curState.conversationId) {
					recordUserPrompt({ ...curState, engine: currentChat.engine }, orderTargets);
				}
			}
		} else if (msg.type === "queue_remove") {
			dispatch({
				type: "optimistic_queue_remove",
				kind: msg.kind,
				text: msg.text,
				index: msg.index,
				id: msg.id,
			});
		}
		if (msg.type === "tool_approval_response") {
			if (msg.global && msg.owner) {
				dispatch({ type: "global_approval", id: msg.id, owner: msg.owner });
			} else {
				const currentApproval = chatApi.current.chat.approval;
				dispatch({
					type: "tool_approval",
					approval: currentApproval?.id === msg.id ? null : currentApproval,
					resolvedId: msg.id,
				});
			}
		}
		if (msg.type === "question_answer") {
			if (msg.global) {
				dispatch({ type: "global_question", id: msg.id, owner: msg.owner });
			}
			dispatch({ type: "question_queue_answered", id: msg.id, owner: msg.owner });
			answeredQuestionsRef.current.add(msg.id);
			if (answeredQuestionsRef.current.size > 64) {
				const oldest = answeredQuestionsRef.current.values().next().value;
				if (oldest !== undefined) answeredQuestionsRef.current.delete(oldest);
			}
			if (msg.owner) {
				if (chatApi.current.chat.question?.id === msg.id) {
					dispatch({ type: "question", question: null });
				}
				const cur = chatApi.current.chat.remoteQuestion;
				if (cur && cur.id === msg.id && cur.owner === msg.owner) dispatch({ type: "remote_question", question: null });
			} else {
				questionSourceRef.current = "live";
				dispatch({ type: "question", question: null });
			}
		}
		return true;
	}
	return false;
}
