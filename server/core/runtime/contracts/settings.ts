import type { ApprovalRule } from "../approval-rules.js";
import type {
	ClientMessage,
	ThinkingLevel,
	UiApprovalRule,
	UiLayoutPrefs,
	UiSubagentTemplate,
} from "../../../../shared/protocol.js";

type PromptMode = "append" | "replace";

export type PresetExportMessage = Extract<ClientMessage, { type: "preset_export" }>;
export type PresetImportMessage = Extract<ClientMessage, { type: "preset_import" }>;
export type PresetImportUrlMessage = Extract<ClientMessage, { type: "preset_import_url" }>;
export type PresetCatalogMessage = Extract<ClientMessage, { type: "preset_catalog" }>;
export type PresetShareMessage = Extract<ClientMessage, { type: "preset_share" }>;

export interface SettingsPatchInput {
	promptMode?: PromptMode;
	customSystemPrompt?: string;
	promptTemplate?: string;
	promptOverrides?: Record<string, string>;
	disabledSkills?: string[];
	disabledExtensions?: string[];
	disabledPlugins?: string[];
	disabledMarkers?: string[];
	uiLayout?: UiLayoutPrefs;
	terminalToolsEnabled?: boolean;
	terminalBash?: boolean;
	terminalBashIdleMs?: number;
	terminalBashMaxForegroundMs?: number;
	thinkingWrap?: boolean;
	toolsWrap?: boolean;
	toolImagesEnabled?: boolean;
	keepRecentMessages?: number;
	compactionPreviewTurns?: number;
	showForkedParentSessions?: boolean;
	visionBridgeEnabled?: boolean;
	visionBridgeModel?: string | null;
	visionBridgePromptMode?: PromptMode;
	visionBridgePrompt?: string;
	scmCommitMsgPromptMode?: PromptMode;
	scmCommitMsgPrompt?: string;
	quickAskEnabled?: boolean;
	quickAskModel?: string | null;
	quickAskThinking?: ThinkingLevel;
	botDraftModel?: string | null;
	botDraftThinking?: ThinkingLevel;
	botDraftPrompt?: string;
	quickAskSystemPrompt?: string;
	quickAskExplainPrompt?: string;
	composerCompleteEnabled?: boolean;
	composerCompleteModel?: string | null;
	composerCompleteMinChars?: number;
	composerCompleteAutoContinue?: boolean;
	composerCompletePrompt?: string;
	composerCompleteReference?: string;
	composerCompleteContextScope?: "off" | "recent" | "last_assistant";
	composerCompleteWorkspaceContext?: boolean;
	pasteLongTextThreshold?: number;
	reviewPrompt?: string;
	reviewDisabledSkills?: string[];
	[key: string]: unknown;
}

export interface CompactionPatchHooks {
	takeProvidedSummary?: () => string | undefined;

	isCheckpointPending?: () => boolean;

	onAutoCompactionFailure?: (info: {
		consecutiveFailures: number;
		suspended: boolean;
		cooldownMs: number;
		reason: string;
		error: string;
	}) => void;
}

export interface SettingsFramePort {
	push(): void;

	refreshResources(): void;

	set(partial: Record<string, unknown>): Promise<void>;

	savePreset(name: string, groups?: readonly string[]): Promise<void>;
	applyPreset(name: string): Promise<void>;
	deletePreset(name: string): Promise<void>;
	exportPreset(msg: PresetExportMessage): Promise<void>;
	importPreset(msg: PresetImportMessage): Promise<void>;
	importPresetFromUrl(msg: PresetImportUrlMessage): Promise<void>;
	pushPresetCatalog(msg: PresetCatalogMessage): Promise<void>;
	sharePreset(msg: PresetShareMessage): Promise<void>;

	saveApprovalRule(rule: UiApprovalRule): Promise<void>;
	saveApprovalRules(rules: UiApprovalRule[]): Promise<void>;
	deleteApprovalRule(id: string): Promise<void>;
	resetBuiltinApprovalRule(id: string): Promise<void>;

	approvalRules?(): ApprovalRule[];

	applySessionOverrides?(session?: unknown): void;

	applyCompactionOverrides?(session?: unknown): void;

	installCompactionPatch?(session: unknown, hooks: CompactionPatchHooks): void;

	applyCompactionBoundary?(session: unknown, keepRecentTokens?: number): void;

	saveTemplate(template: UiSubagentTemplate): Promise<void>;
	deleteTemplate(name: string): Promise<void>;

	subagentTemplates(): readonly UiSubagentTemplate[];

	setDisabledMarkers?(names: string[]): void;

	applyRuntime?(): Promise<void>;

	setLocale?(locale: string): Promise<void>;
}
