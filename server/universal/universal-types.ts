import type { UiMessage } from "../../shared/protocol.js";
import type { SubagentState } from "../subagents.js";
import type { SubagentTemplate } from "../subagent-templates.js";
import type { ContextWindowSource } from "../core/runtime/context-usage-percent.js";

export interface UniversalConversationStats {
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage: {
		tokens: number | null;
		contextWindow: number;
		percent: number | null;

		contextWindowSource?: ContextWindowSource;
	};
}

export interface UniversalConversation {
	engine?: string;
	cwd?: string;
	id: string;
	title: string;
	driverSessionId?: string;

	pendingContextRebuild?: boolean;
	createdAt: number;
	turnTiming?: { startedAt: number; finishedAt?: number } | null;
	updatedAt: number;
	messages: UiMessage[];

	messageCount?: number;
	firstMessage?: string;
	editedAt?: number;
	pinned?: boolean;
	isEphemeral?: boolean;

	planMode?: boolean;

	delegateMode?: boolean;

	delegateConvId?: string;

	handoffFrom?: { conversationId: string; engine: string; at: number };
	stats?: UniversalConversationStats;

	isSubagent?: boolean;
	subagentType?: string;
	subagentPrompt?: string;
	subagentParentId?: string;

	subagentParentEngine?: string;
	subagentState?: SubagentState;
	subagentStreaming?: boolean;
	subagentError?: string;
	subagentCanceled?: boolean;

	subagentNotifyOnDone?: boolean;

	subagentNotifyAt?: number;

	subagentNotifyError?: string;
	subagentTemplate?: SubagentTemplate;
	subagentModel?: string;

	subagentThinking?: string;
	subagentHandoffTo?: string[];
	subagentHandoffFrom?: string[];

	subagentReadOnly?: boolean;

	subagentAcpSessionId?: string;

	subagentCancelable?: boolean;

	subagentUnknown?: boolean;
	subagentRequiresAction?: boolean;
}

export interface ActiveTurnState {
	userMessageId: string;
	assistantMessageId: string;
	thinkingText: string;
	assistantText: string;
	activeToolCalls: Map<
		string,
		{
			id: string;
			name: string;
			argumentsText: string;
			startTime: number;
		}
	>;
}

export function subagentParentEngineOf(
	conv: { subagentParentEngine?: string; subagentParentId?: string },
	fallback: string,
): string {
	if (conv.subagentParentEngine) return conv.subagentParentEngine;
	const parentId = String(conv.subagentParentId ?? "");
	if (!parentId) return fallback;
	return /^(uconv-|subconv-)/i.test(parentId) ? fallback : "pi";
}

export function subagentParentIsUniversal(conv: { subagentParentEngine?: string; subagentParentId?: string }): boolean {
	if (conv.subagentParentEngine) return conv.subagentParentEngine !== "pi";
	return /^(uconv-|subconv-)/i.test(String(conv.subagentParentId ?? ""));
}
