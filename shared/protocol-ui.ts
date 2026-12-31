import type { SessionKey } from "./session.js";
import type {
	ContextCategoryUsage,
	NativeCliConversation,
	PlanState,
	QueuedPromptItem,
	SandboxInfo,
	UiActionSuggestion,
	UiPendingQuestion,
	UiToolApproval,
	WorktreeInfo,
} from "./protocol.js";
import type { ComposerDraftValue } from "./composer-draft.js";
import type { ModelErrorReport } from "./model-error-types.js";

export interface UiTextBlock {
	type: "text";
	text: string;
	truncated?: boolean;
}

export interface UiThinkingBlock {
	type: "thinking";
	thinking: string;
}

export interface UiToolCallBlock {
	type: "toolCall";
	id: string;
	name: string;
	argumentsText?: string;
	argumentsTruncated?: boolean;
}

export interface UiImageBlock {
	type: "image";
	dataUrl?: string;
	mimeType?: string;
}

export interface UiBashBlock {
	type: "bash";
	command: string;
	output: string;
	exitCode?: number;
	cancelled?: boolean;
	truncated?: boolean;
}

export type UiContentBlock =
	UiTextBlock | UiThinkingBlock | UiToolCallBlock | UiImageBlock | UiBashBlock | { type: string; [k: string]: unknown };

export interface UiMessageUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoning?: number;
}

export interface UiMessage {
	id: string;

	clientId?: string;
	role: string;
	content: UiContentBlock[];
	timestamp?: number;
	durationMs?: number;
	model?: string;
	provider?: string;
	usageCost?: number;
	usage?: UiMessageUsage;
	stopReason?: string;
	errorMessage?: string;

	errorInfo?: ModelErrorReport;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	customType?: string;
	details?: unknown;
	tokensBefore?: number;

	historyAvailable?: boolean;
}

export interface UiModelInfo {
	id: string;
	name: string;
	provider: string;
	vision: boolean;
}

export type ServiceSupervisor = "launchd" | "systemd" | "windows-watchdog";

export interface UiServiceInfo {
	name: string;
	supervisor: ServiceSupervisor;
}

export type KernelInstallKind = "global-npm" | "packaged" | "source";

export interface KernelPublicInfo {
	mode: "service" | "standalone";
	supervisor: ServiceSupervisor | null;
	serviceName: string | null;
	version: string;
	installKind: KernelInstallKind;
	startedAt: number;
	uptimeMs: number;

	protocol: number;

	minShell: number;

	lock: "held" | "disabled";
}

export interface UiHostMetrics {
	cpuPercent: number | null;
	memoryPercent: number;
}

import type { AgentEngineCapabilities, DshPermissionOption, UiAgentPreset } from "./protocol-contracts.js";
export type { AgentEngineCapabilities, DshPermissionOption, UiAgentPreset };

export type EngineId = import("./engine-catalog.js").NativeCliEngineId;

export interface EngineStatus {
	id: string;
	installed: boolean;
	packageName?: string;
	version?: string;
	latestVersion?: string | null;
	hasUpdate?: boolean;
	updating?: boolean;
	uninstalling?: boolean;
}

export interface UiState {
	sessionKey?: SessionKey;
	nativeCli?: NativeCliConversation;
	sharedConversation?: {
		owner: string;
		conversationId: string;
		readOnly?: boolean;

		controller?: string;
	} | null;

	readOnly?: boolean;
	clientId: string;
	cwd: string;
	sessionId: string;
	sessionFile?: string;
	engineCapabilities?: AgentEngineCapabilities;
	workspaceRoots?: string[];
	homeDir?: string;
	desktopDir?: string;
	conversationId: string;
	isEphemeral?: boolean;
	sandbox?: SandboxInfo | null;
	worktree?: WorktreeInfo | null;
	rev: number;
	messages: UiMessage[];
	historyStart?: number;
	historyTotal?: number;
	historyGeneration?: string;
	streamingMessage: UiMessage | null;
	isStreaming: boolean;
	completionPending?: boolean;
	turnTiming?: { startedAt: number; finishedAt?: number } | null;
	model: UiModelInfo | null;
	thinkingLevel: string;
	agentPreset?: { id: string; name: string; locked: boolean } | null;

	bot?: { id: string; name: string } | null;
	permission?: string | null;
	availableThinkingLevels: string[];
	queue: {
		steering: string[];
		followUp: string[];
		entries?: {
			steering: QueuedPromptItem[];
			followUp: QueuedPromptItem[];
		};
	};
	errorMessage?: string;
	retry?: {
		attempt: number;
		maxAttempts: number;
		delayMs: number;
		errorMessage: string;
	} | null;
	compaction?: {
		reason: string;
		startedAt: number;
	} | null;
	pendingQuestion?: UiPendingQuestion | null;
	actionSuggestions?: UiActionSuggestion[] | null;
	pendingApproval?: UiToolApproval | null;
	pendingApprovals?: UiToolApproval[];
	subagentHandoffs?: Array<{ fromRunId: string; toRunId: string; timestamp: number }>;
	plan?: PlanState | null;
	planMode?: boolean;
	delegateMode?: boolean;
	delegateConvId?: string | null;

	draft?: ComposerDraftValue | null;
	tools: string[];
	version: number;
	piConfigured: boolean;
	piAgentInstalled: boolean;
	stats: {
		totalMessages: number;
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
			estimated?: boolean;
			softCap?: number | null;
			contextWindowSource?: "discovered" | "override" | "unknown";
			categories?: ContextCategoryUsage[];
		};
	};
	modelDiscovery?: { status: "ok" | "stale" | "error" | "empty"; updatedAt?: number; error?: string };
}

export interface EngineQuotaPool {
	label: string;
	remainingPercent: number;
	windowLabel?: string;
	resetAt?: number;
}

export interface EngineQuotaSnapshot {
	engine: string;
	status: "ok" | "stale" | "unsupported" | "error";
	primary?: EngineQuotaPool;
	pools?: EngineQuotaPool[];
	credits?: {
		label: string;
		remaining?: number;
		unit?: string;
	};
	updatedAt: number;
	error?: string;
}
