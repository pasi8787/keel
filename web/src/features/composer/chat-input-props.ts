import type {
	FileSearchResult,
	GoalStatus,
	ModelInfo,
	ProviderKeyInfo,
	ProviderStatus,
	SlashCommandInfo,
	UiAgentPreset,
	UiMessage,
	UiState,
} from "../../types";
import type { DshPermissionOption } from "../../types";
import type { DraftAttachmentRef } from "../../composer-draft";
import type { RecapContext } from "../../recap";
import type { ComposerAttachmentItem } from "./ComposerAttachmentChips";
import type { DshPresetInfo } from "../../components/DshPresetBar";

export interface ChatInputProps {
	groupDevices?: readonly import("../../device-group-messages").GroupDevice[];
	groupReady?: boolean;
	groupPrimaryBotName?: string;
	groupConversationError?: string;
	groupConversations?: readonly import("../../device-group-messages").GroupBotConversation[];
	onGroupSend?: (
		text: string,
		targets: string[],
		conversationId?: string,
		options?: { planOnly?: boolean },
	) => Promise<boolean>;
	onAbort?: () => void;
	composerLeading?: import("../../ui-slots").UiSlotEntry[];
	composerActions?: import("../../ui-slots").UiSlotEntry[];
	onUiAction?: (item: import("../../ui-slots").UiSlotEntry, value?: string) => void;
	promptTemplateChip?: import("react").ReactNode | null;
	streaming: boolean;
	messages: UiMessage[];
	slashCommands: SlashCommandInfo[];
	modelState: {
		model: UiState["model"];
		thinkingLevel: UiState["thinkingLevel"];
		availableThinkingLevels: UiState["availableThinkingLevels"];
	} | null;
	models: ModelInfo[];
	modelsLoading: boolean;

	attachments: ComposerAttachmentItem[];

	onRemoveAttachment: (path: string, options?: { keepToken?: boolean }) => void;

	pendingUploads?: import("./ComposerAttachmentChips").ComposerPendingUpload[];
	onAnnotateImage?: (attachment: ComposerAttachmentItem, dataUrl: string) => void | Promise<void>;
	onAddImageFiles: (files: File[]) => void;
	onAddLocalFiles: (files: File[]) => void;
	onAddPathAttachment?: (a: {
		path: string;
		name: string;
		mode?: "inline" | "reference" | "lines" | "page" | "canvas";
		isDir?: boolean;
		lines?: { start: number; end: number };
		silent?: boolean;
	}) => void;
	fileSearch?: { reqId: number; ok: boolean; results: FileSearchResult[] } | null;
	onSearchFiles?: (reqId: number, query: string) => void;
	onNotice: (level: "info" | "warning" | "error", text: string) => void;
	onSent: () => void;
	onManageModels: () => void;
	recallDrafts?: { text: string; seq: number }[];
	providerKeys: Record<string, ProviderKeyInfo[]>;
	providers?: ProviderStatus[];

	defaultModel: string | null;
	quickPhrases: string[];
	quickPhrasesEnabled: boolean;
	composerCompleteEnabled?: boolean;
	composerCompleteMinChars?: number;
	composerCompleteAutoContinue?: boolean;
	pasteLongTextThreshold?: number;
	dshPermCurrent?: string | null;
	claudePermCurrent?: string | null;
	claudePermModes?: string[];
	dshPermOptions?: DshPermissionOption[];
	dshPermDefault?: string;
	dshPreset?: DshPresetInfo | null;
	dshPresets?: UiAgentPreset[];
	dshPresetDefault?: string;
	dshBlank?: boolean;
	conversationId?: string;
	switchUnconfirmed?: boolean;
	planMode?: boolean;
	sessionDraft?: { text: string; attachments?: DraftAttachmentRef[]; ts: number } | null;
	sessionId?: string;
	preserveDraftAcrossConversations?: boolean;
	goal?: GoalStatus | null;
	goalModeEnabled?: boolean;
	botDraftPrompt?: string;
	botDraftDefaultPrompt?: string;
	activeBotId?: string | null;

	recapContext?: RecapContext;
}
