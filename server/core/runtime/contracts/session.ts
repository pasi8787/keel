import type { ConversationId } from "./ids.js";
import type {
	QueuedImageRef,
	QueuedPromptAttachment,
	ServerMessage,
	UiToolPromptOverride,
} from "../../../../shared/protocol.js";

export interface TurnImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

export interface TurnInput {
	text: string;
	clientId?: string;

	controllerId?: string;
	visibleText?: string;
	images?: TurnImageContent[];
	queuedImages?: QueuedImageRef[];
	attachments?: QueuedPromptAttachment[];
}

export interface SessionSettingsPort {
	setDefaultModelAndProvider?(provider?: string, modelId?: string): void;
	setModelThinkingLevel?(provider: string, modelId: string, level: string): void;
	getEnabledModels?(): string[] | undefined;
}

export interface TurnCapableSession {
	readonly sessionId?: string;
	readonly sessionFile?: string;
	readonly messages?: readonly unknown[];
	readonly isStreaming?: boolean;
	readonly thinkingLevel?: string;
	readonly model?: unknown;
	dispose(): void;
	abort?(): Promise<void> | void;
	getLastAssistantText?(): string | undefined;
	getAvailableThinkingLevels?(): string[];
	subscribe?(listener: (event: unknown) => void): () => void;

	compact?(instructions?: string): Promise<unknown> | unknown;

	clearQueue?(): { steering: string[]; followUp: string[] };

	setModel?(model: unknown): Promise<void> | void;
	setThinkingLevel?(level: string, options?: { persist?: boolean }): void;

	sendCustomMessage?(
		message: { customType: string; content: unknown; display: boolean; details?: unknown },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void>;
	settingsManager?: SessionSettingsPort;
}

export interface NoteStructured {
	customType: string;
	details?: unknown;
	triggerTurn?: boolean;
}

export interface TurnStartOptions {
	deliverAs?: "steer" | "followUp";
	turnId?: string;

	onDisposition?(disposition: TurnPromptDisposition): void;
}

export type TurnPromptDisposition = "started" | "queued" | "handled";

/**
 * 一条输入提交的受理结论。
 *
 * `ok:false` 只表示**这一轮没有进去**（会话打不开 / 被引擎拒收 / 提交前就放弃了），
 * 用于外部发起方如实报失败（定时任务的回执就是这么来的）；进来之后的模型错误不属于这里。
 */
export interface TurnSubmitVerdict {
	ok: boolean;
	error?: string;
}

export interface TurnEvents {
	onStreamingChanged?(conversationId: ConversationId, streaming: boolean, at: number): void;

	onTurnSettled?(conversationId: ConversationId, outcome: TurnOutcome, at: number, error?: unknown): void;
}

export type TurnOutcome = "done" | "failed" | "aborted";

export interface ToolSummaryView {
	name: string;
	namespace?: { name?: string };
	exposure?: string;
	description?: unknown;
	parameters?: unknown;
	promptGuidelines?: unknown;
	sourceInfo?: unknown;
}

export interface ToolDefinitionView {
	description?: unknown;
	promptSnippet?: unknown;
	promptGuidelines?: unknown;
}

export interface ToolInventory {
	getAllTools(): readonly ToolSummaryView[];
	getToolDefinition(name: string): ToolDefinitionView | undefined;
	getActiveToolNames(): readonly string[];
}

export type ToolInfoPayload = Omit<Extract<ServerMessage, { type: "tool_info" }>, "type">;
export type ToolPromptPayload = Omit<Extract<ServerMessage, { type: "tool_prompt" }>, "type">;

export interface ToolInfoRaw {
	label?: unknown;
	description?: unknown;
	promptSnippet?: unknown;
	promptGuidelines?: unknown;
	parameters?: unknown;
	sourceInfo?: unknown;
}

export interface ToolInfoPort {
	promptOverrideOf(name: string): UiToolPromptOverride | null;

	presentInfo(input: {
		name: string;
		base?: ToolInfoRaw;
		override: UiToolPromptOverride | null;
		active: boolean;
	}): ToolInfoPayload;
}
