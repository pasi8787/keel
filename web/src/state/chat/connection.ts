import type { Dispatch, MutableRefObject } from "react";
import { setAppGlobals, type AppSendContext } from "../../app-globals";
import { CANVAS_LIST_EVENT } from "../../canvas-mentions";
import { receiveCompactedMessages } from "../../compacted-history-state";
import { syncKnownInlineMarkers } from "../../components/Message";
import { loadConversationOrderFromServer, recordUserPrompt } from "../../conversation-order";
import { earlierPageNeedsResync } from "../../history-window";
import type { MessageKey } from "../../i18n/catalog";
import { isMobileRuntime } from "../../mobile-runtime";
import { handleNativeCliEvent, resolveNativeCliControlResult } from "../../native-cli-events";
import { resolveNewChatResult } from "../../new-chat-request";
import { applyNotificationsPush, type NotificationItem } from "../../notification-state";
import type { QuestionSource } from "../../pending-question";
import { settleIntent, type PendingCwd } from "../../pending-workspace";
import { phoneHost } from "../../phone-control";
import { resolveCatalogSyncResult } from "../../plugin-host";
import { emitPluginData } from "../../plugin-loader";
import { ingestPluginLogsData } from "../../plugin-logs";
import { confirmQuestionAnswer, resendUnconfirmedAnswers, resetUnconfirmedAnswers } from "../../question-answer-relay";
import { dispatchRemoteSshMessage } from "../../remote-ssh-client";
import { makeTerminalBridge, setTerminalLinkState } from "../../terminal-bridge";
import { receiveToolInfo } from "../../tool-info-state";
import { receiveToolPrompt } from "../../tool-prompt-state";
import { emitTuiOverlayRender, resetTuiOverlayRender } from "../../tui-overlay-bridge";
import type { ClientMessage, ServerMessage, UiPendingQuestion, UiProviderConfig } from "../../types";
import { currentUiLocale } from "../../ui-locale.js";
import { getClientId, logUnknownServerMessage } from "./client-id";
import { FrameCoalescer } from "./frame-coalesce";
import { dispatchFrame } from "./frames";
import type { FrameContext } from "./frames/types";
import { reconcileRemovedProjects } from "./project-removal";
import { wsUrl } from "./session-cache";
import type { Action, ChatState, PresetImportState } from "./types";

export const WS_CLOSING = typeof WebSocket !== "undefined" && WebSocket.CLOSING !== undefined ? WebSocket.CLOSING : 2;
export const WS_CLOSED = typeof WebSocket !== "undefined" && WebSocket.CLOSED !== undefined ? WebSocket.CLOSED : 3;

export interface ConnectionDeps {
	t: (key: MessageKey) => string;
	wsRef: MutableRefObject<WebSocket | null>;
	bridgeRef: MutableRefObject<ReturnType<typeof makeTerminalBridge>>;
	retryRef: MutableRefObject<number>;
	timerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
	aliveRef: MutableRefObject<boolean>;
	lastBeatRef: MutableRefObject<number>;
	noticeId: MutableRefObject<number>;
	lastDeltaSeqRef: MutableRefObject<Map<string, number>>;
	pendingCwdRef: MutableRefObject<PendingCwd>;
	pendingNewChatPromoteRef: MutableRefObject<{ prevConvId?: string } | null>;
	answeredQuestionsRef: MutableRefObject<Set<string>>;
	questionSourceRef: MutableRefObject<QuestionSource>;
	serverRunIdRef: MutableRefObject<string | null>;
	chatApi: MutableRefObject<{ chat: ChatState }>;

	ops: import("./navigation-ops/ops").NavigationOps;
	dispatch: Dispatch<Action>;
	send: (msg: ClientMessage, context?: AppSendContext) => boolean;
	requestState: (ws: WebSocket | null) => void;
	scheduleResync: () => void;
	noteDeltaSeq: (conversationId: string, seq: number) => void;
	syncPendingQuestion: (p: UiPendingQuestion | null | undefined, activeConversationId: string) => void;
	reconnect: () => void;
}

export function openChatSocket(deps: ConnectionDeps): void {
	const {
		t,
		wsRef,
		bridgeRef,
		retryRef,
		timerRef,
		aliveRef,
		lastBeatRef,
		noticeId,
		lastDeltaSeqRef,
		pendingCwdRef,
		pendingNewChatPromoteRef,
		answeredQuestionsRef,
		questionSourceRef,
		serverRunIdRef,
		chatApi,
		dispatch,
		ops,
		send,
		requestState,
		scheduleResync,
		noteDeltaSeq,
		syncPendingQuestion,
		reconnect: connect,
	} = deps;

	if (!aliveRef.current) return;
	dispatch({ type: "status", status: "connecting" });
	const ws = new WebSocket(wsUrl());
	wsRef.current = ws;
	let helloSentAt = 0;

	const currentActiveId = (): string | undefined => undefined;

	const frameCtx: FrameContext = {
		ws,
		wsRef,
		bridgeRef,
		chatApi,
		dispatch,
		send,
		t,
		noticeId,
		pendingCwdRef,
		pendingNewChatPromoteRef,
		answeredQuestionsRef,
		questionSourceRef,
		serverRunIdRef,
		retryRef,
		lastDeltaSeqRef,
		requestState,
		scheduleResync,
		noteDeltaSeq,
		syncPendingQuestion,
		reconnect: connect,
		handshakeLatencyMs: () => (helloSentAt > 0 ? Math.max(0, Math.round(performance.now() - helloSentAt)) : null),
		syncActiveId: () => undefined,
		setSyncActiveId: () => {},
		setLastReactActiveId: () => {},
		currentActiveId,
	};

	ws.onopen = () => {
		if (wsRef.current !== ws) return;
		dispatch({ type: "status", status: "open" });
		setTerminalLinkState("open");
		lastBeatRef.current = Date.now();
		helloSentAt = performance.now();
		ws.send(
			JSON.stringify({
				type: "hello",
				clientId: getClientId(),
				locale: currentUiLocale(),
			} satisfies ClientMessage),
		);
	};

	// 连续增量帧并成一帧再 dispatch：手机上（尤其走隧道）帧是成簇来的，
	// 一帧一渲会把整棵消息树连渲好几次，肉眼就是「跳」。
	const coalescer = new FrameCoalescer({
		deliver: (msg) => {
			if (!dispatchFrame(frameCtx, msg)) logUnknownServerMessage(msg.type);
		},
	});

	ws.onmessage = (ev) => {
		if (wsRef.current !== ws) return;
		lastBeatRef.current = Date.now();
		let msg: ServerMessage;
		try {
			msg = JSON.parse(ev.data as string) as ServerMessage;
		} catch {
			return;
		}

		ops.noteFrame(msg);
		coalescer.push(msg);
	};

	ws.onclose = () => {
		if (wsRef.current !== ws) return;
		coalescer.flush();
		wsRef.current = null;

		setTerminalLinkState("reconnecting");

		ops.noteConnection(false);
		if (!aliveRef.current) return;
		dispatch({ type: "status", status: "closed" });
		const delay = Math.min(1000 * 2 ** retryRef.current, 10_000);
		retryRef.current += 1;
		timerRef.current = setTimeout(() => {
			timerRef.current = null;
			connect();
		}, delay);
	};

	ws.onerror = () => {};
}
