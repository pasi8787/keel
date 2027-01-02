import type { NativeCliInheritModel } from "./engine-catalog.js";
import type {
	EngineId,
	QueueMode,
	ThinkingLevel,
	UiApprovalPolicyState,
	UiApprovalRule,
	UiExtensionInfo,
	UiLayoutPrefs,
	UiSkillInfo,
} from "./protocol.js";

export interface UiSettingsPreset {
	name: string;

	scope?: "prompt";
	plugins?: UiPresetPluginDependency[];
	promptMode: "append" | "replace";
	customSystemPrompt: string;
	promptTemplate: string;
	promptOverrides: Record<string, string>;
	promptDisabled: string[];
	disabledSkills: string[];
	disabledExtensions: string[];
	reviewPrompt: string;
	reviewDisabledSkills: string[];
}

export interface UiPresetCatalogEntry {
	id: string;
	name: string;
	description: string;
	author: string;
	tags: string[];
	url: string;
	issueUrl: string;
	updatedAt: string;
	summary?: {
		promptMode: string;
		skills: number;
		agentTools: number;
		hasTemplate: boolean;
		hasReviewPrompt: boolean;
	};
}

export interface UiPresetPluginDependency {
	id: string;
	name?: string;
	source?: string;
	version?: string;
}

export interface UiPresetImportPreview {
	plugins?: UiPresetPluginDependency[];
	name: string;
	description: string;
	author: string;
	tags: string[];
	format: string;
	version: number;
	fields: string[];
	ignored: string[];
	rejected: string[];
	replaces: boolean;
	summary: NonNullable<UiPresetCatalogEntry["summary"]>;
	settings?: Record<string, unknown>;
	customSystemPrompt: string;
	promptTemplate: string;
	reviewPrompt: string;
	disabledSkills: string[];
	disabledExtensions: string[];
	promptDisabled: string[];
}

export type SubagentSecurityMode = "normal" | "readonly" | "verify";

export interface UiSubagentTemplate {
	name: string;
	description: string;
	descriptionEn?: string;
	promptMode: "append" | "replace";
	systemPrompt: string;
	systemPromptEn?: string;
	enabledSkills: string[];
	enabledExtensions: string[];
	model: string;
	thinkingLevel: string;
	enabled: boolean;

	securityMode?: SubagentSecurityMode;
}

export interface UiVisionBridgeModel {
	provider: string;
	id: string;
	label: string;
}

export type McpScope = "global" | "project";

export type McpExposure = "codemode" | "deferred" | "direct" | "hidden";

export interface UiMcpToolInfo {
	name: string;
	description?: string;
}

export interface UiMcpServer {
	name: string;
	scope: McpScope;
	command?: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	url?: string;
	headers?: Record<string, string>;
	type?: "stdio" | "http" | "streamable-http";
	timeout?: number;
	protocolVersion?: string;
	enabled?: boolean;
	description?: string;

	exposure?: McpExposure | null;

	toolExposure?: Record<string, McpExposure> | null;
	status?: "running" | "stopped" | "error";
	overriddenBy?: McpScope;
	usingPreviousConfig?: boolean;
	error?: string;
	tools?: UiMcpToolInfo[];
}

export interface RemoteMcpServer {
	id: string;
	name: string;
	displayName?: string;
	description: string;
	homepage?: string;
	package?: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	transport: "stdio" | "http";
	source: string;
	downloads?: number;
	verified?: boolean;
	iconUrl?: string;
}

export interface RemoteSkillSummary {
	id: string;
	name: string;
	description: string;
	repo: string;
	url?: string;
}

export interface UiMarkerInfo {
	name: string;
	enabled: boolean;
	guidance: string[];
	label?: string;
	pluginId?: string;
}

export interface UiToolPromptOverride {
	description?: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
}

export interface UiBridgedToolInfo {
	name: string;
	label?: string;
	description?: string;
	source: "host" | "plugin" | "engine";
	pluginId?: string;
}

export type ToolBridgeEngineId = Exclude<EngineId, "pi">;
export type ToolBridgeTransport = "http-mcp" | "in-process" | "none";

export interface UiToolBridgeConfig {
	enabled: boolean;
	disabledHostTools: string[];
	disabledPluginTools: string[];
}

export interface UiToolBridgeState extends UiToolBridgeConfig {
	engine: ToolBridgeEngineId;
	tools: UiBridgedToolInfo[];
	supported: boolean;
	transport: ToolBridgeTransport;
	blockedReason?: string;
}

export interface ToolBridgeSettingsPatch {
	engine: ToolBridgeEngineId;
	enabled?: boolean;
	disabledHostTools?: string[];
	disabledPluginTools?: string[];
}

export interface QuickAskAttachment {
	id: string;
	kind: "file" | "directory" | "conversation";
	name: string;
	content: string;
	path?: string;
	image?: { data: string; mimeType: string };
}

export interface QuickAskMessage {
	role: "user" | "assistant";
	content: string;
	attachments?: QuickAskAttachment[];
}

export type QuickAskTranslateTarget =
	"auto" | "zh-CN" | "zh-TW" | "en" | "ja" | "ko" | "de" | "fr" | "es" | "ru" | "pt" | "it" | "tr";
export type QuickAskTranslateStyle = "natural" | "literal" | "technical";
export type QuickAskContextSource =
	| { kind: "file" | "directory"; path: string; cwd?: string }
	| { kind: "conversation"; conversationId?: string; sessionFile?: string; owner?: string }
	| { kind: "upload"; name: string; data: string; mimeType?: string };
export interface QuickAskContextRequest {
	source: QuickAskContextSource;
	scope?: "recent" | "full" | "listing" | "content";
	clientId?: string;
}

export type QuickAskStreamEvent =
	| { type: "start"; model: string }
	| { type: "delta"; text: string }
	| { type: "done"; text: string; model: string }
	| { type: "error"; error: string };

export interface UiSettingsState {
	promptMode: "append" | "replace";
	customSystemPrompt: string;
	promptTemplate: string;
	promptOverrides: Record<string, string>;
	promptDisabled: string[];
	toolPromptOverrides: Record<string, UiToolPromptOverride>;
	toolBridge?: UiToolBridgeState;
	disabledSkills: string[];
	disabledExtensions: string[];
	disabledAgentTools: string[];

	toolOnDemandTools: string[];
	disabledPluginTools: string[];

	nativeCliInheritModel: NativeCliInheritModel;
	terminalToolsEnabled: boolean;
	terminalBash: boolean;
	terminalBashIdleMs: number;
	terminalBashMaxForegroundMs: number;
	toolWatchdogTimeoutMs: number;
	readDirEnabled: boolean;
	bgAutoCleanupMin: number;
	toolLazyLoading: boolean;
	internalMcpEnabled?: boolean;
	codemodeMode: "on" | "only";
	codemodeInlineBudget: number;
	questionnaireEnabled: boolean;
	questionPresentation?: "queue" | "all" | "manual";
	toolApprovalPresentation?: "queue" | "all" | "manual";
	questionTimeoutSeconds?: number;
	toolApprovalEnabled: boolean;
	approvalPolicy: UiApprovalPolicyState;
	approvalRules: UiApprovalRule[];
	/** 用户自存的额外审批安全根（绝对路径）：只进审批规则求值，不进工具层写入边界。 */
	allowRoots?: string[];
	parallelReminderEnabled: boolean;
	goalModeEnabled: boolean;
	thinkingWrap: boolean;
	devNoCache?: boolean;
	autoReload?: boolean;
	toolsWrap: boolean;
	toolImagesEnabled: boolean;
	keepRecentMessages: number;

	compactionPreviewTurns: number;
	reversePagination?: boolean;
	showForkedParentSessions: boolean;
	retainFinishedConversations: boolean;
	bgTaskWakeMode: "failures" | "batch" | "never";
	openRecentSessionOnProjectSwitch: boolean;
	skillsFullText: string[];
	skillsCatalogMaxDesc: number;
	skillsCatalogShowLocation: boolean;
	skillsCatalogBudget: number;
	skillsMaxFileBytes: number;
	skillsFullTextMaxBytes: number;
	chatUploadMaxMb?: number;
	workspaceUploadMaxMb?: number;
	folderUploadMaxMb?: number;
	visionBridgeEnabled: boolean;
	visionBridgeModel: string | null;
	decisionProvider?: "builtin" | "jev" | "openai-json";
	decisionModel?: string | null;
	decisionEndpoint?: string;
	decisionApiKey?: string;
	visionBridgePromptMode: "append" | "replace";
	visionBridgePrompt: string;
	scmCommitMsgPromptMode: "append" | "replace";
	scmCommitMsgPrompt: string;
	quickAskEnabled: boolean;
	quickAskModel: string | null;
	quickAskThinking: ThinkingLevel;
	botDraftModel: string | null;
	botDraftThinking: ThinkingLevel;
	botDraftPrompt: string;
	quickAskSystemPrompt: string;
	quickAskExplainPrompt: string;
	quickAskTranslateModel: string | null;
	quickAskTranslateEnabled: boolean;
	quickAskTranslateTarget: QuickAskTranslateTarget;
	quickAskTranslateStyle: QuickAskTranslateStyle;
	quickAskTranslatePrompt: string;
	quickAskReferenceMenus: boolean;
	composerCompleteEnabled: boolean;
	composerCompleteModel: string | null;
	composerCompleteMinChars: number;
	composerCompleteAutoContinue: boolean;
	composerCompletePrompt: string;
	composerCompleteReference: string;
	composerCompleteContextScope: "off" | "recent" | "last_assistant";
	composerCompleteWorkspaceContext: boolean;
	pasteLongTextThreshold: number;
	quickAskConversationScope: "recent" | "full";
	quickAskFolderScope: "listing" | "content";
	planModePromptMode: "append" | "replace";
	planModePrompt: string;
	reviewPrompt: string;
	reviewDisabledSkills: string[];
	disabledPlugins: string[];
	uiLayout: UiLayoutPrefs;
	effectiveSystemPrompt: string;
	promptSourceDefaults: Record<string, string>;
	promptSections?: { name: string; text: string; chars: number }[];
	toolsSchema: string;
	visionBridgeDefaultPrompt: string;
	scmCommitMsgDefaultPrompt: string;
	planModeDefaultPrompt: string;
	botDraftDefaultPrompt: string;
	visionModels: UiVisionBridgeModel[];
	skills: UiSkillInfo[];
	reviewSkills: UiSkillInfo[];
	extensions: UiExtensionInfo[];
	presets: UiSettingsPreset[];
	disabledMarkers: string[];
	markers: UiMarkerInfo[];
	subagentTemplates: UiSubagentTemplate[];
	subagentDefaultModel: string | null;
	subagentMaxDepth?: number;
	subagentAutoWakeMaxTurns?: number;
	steeringMode: QueueMode;
	followUpMode: QueueMode;
	retryMaxAttempts: number;
	softCapTokens: number;
	softCapByModel: Record<string, number>;
	autoCompactionInstructions: string;
	quickPhrases: string[];
	quickPhrasesEnabled: boolean;
	minimalNewChat: boolean;
	preserveDraftAcrossConversations: boolean;
	quickPhrasesSeeded: boolean;
	subagentModels: UiVisionBridgeModel[];
	subagentDefaultTemplates: string[];
	mcpServers?: UiMcpServer[];
	mcpGlobalConfigPath?: string;
	mcpProjectConfigPath?: string;
}
