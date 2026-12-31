import type { ReactNode } from "react";
import type { Translate } from "../../i18n";
import { parseLpWeights } from "../../left-sections";
import type {
	ElsewhereRunning,
	EngineId,
	NativeCliConfig,
	PluginPanelGroup,
	PluginPanelItem,
	ProjectSummary,
	SessionRowsFrame,
} from "../../types";
import type { UiSlotEntry } from "../../ui-slots";
import { matchesUnreadKeys } from "../../unread-conversations";
import type { WorkspaceTransitionState } from "../../use-chat";

export interface LeftPanelProps {
	sessionFile: string | null;
	elsewhere: ElsewhereRunning[];
	projects: ProjectSummary[];
	activeConversationId: string;
	sharedConversationOwner?: string;
	sharedConversation?: {
		owner: string;
		conversationId: string;
		readOnly?: boolean;
		controller?: string;
	} | null;
	clientId?: string;
	activeGroupId?: string | null;

	activeBotId?: string | null;

	sessionRows?: Record<string, SessionRowsFrame>;
	engine?: string;

	connectionEpoch?: number;
	panelSend: (
		msg:
			| import("../../../../shared/session.js").OpenSessionCommand
			| import("../../../../shared/session.js").SessionCommand
			| { type: "new_chat"; cwd?: string; engine?: EngineId }
			| { type: "new_cli_chat"; config: NativeCliConfig; cwd?: string }
			| { type: "list_sessions"; path?: string; limit?: number }
			| { type: "list_projects" }
			| { type: "switch_session"; path: string; engine?: EngineId; sessionId?: string }
			| { type: "switch_conversation"; id: string; engine?: EngineId }
			| { type: "handoff_conversation"; id: string; engine: string; detailed?: boolean }
			| { type: "set_cwd"; path: string; name?: string }
			| { type: "remove_project"; path: string }
			| { type: "rename_project"; path: string; name: string }
			| { type: "destroy_sandbox"; path: string }
			| { type: "delete_session"; path: string; engine?: EngineId }
			| { type: "trash_session"; path: string; engine?: EngineId }
			| { type: "delete_project_sessions"; path: string }
			| { type: "rename_session"; path: string; name: string }
			| { type: "rename_conversation"; id: string; name: string }
			| { type: "dismiss_conversation"; id: string; withFinishedSubagents?: boolean; force?: boolean; owner?: string }
			| { type: "dismiss_finished_subagents"; parentId?: string }
			| { type: "detach_subagent"; id?: string; path?: string; engine?: EngineId }
			| { type: "stop_subagent"; id: string }
			| { type: "persist_conversation"; id: string }
			| { type: "pin_conversation"; id: string; pinned: boolean }
			| { type: "pin_session"; path: string; pinned: boolean }
			| { type: "take_over_conversation"; owner: string; id: string }
			| { type: "open_shared_conversation"; owner: string; id: string; readOnly?: boolean }
			| { type: "open_scheduled_conversation"; taskId: string; conversationId?: string; sessionFile?: string }
			| { type: "peek_elsewhere_question"; owner: string; id: string }
			| { type: "make_dir"; path: string; setAsCwd?: boolean; name?: string },
	) => boolean;
	active: boolean;
	collapsible?: boolean;
	onToggleCollapse?: () => void;
	uiContextSession?: UiSlotEntry[];
	quickAskReferenceMenus?: boolean;
	botDraftPrompt?: string;
	botDraftDefaultPrompt?: string;
	uiLeftSessions?: UiSlotEntry[];
	uiContextProject?: UiSlotEntry[];
	uiProjectsActions?: UiSlotEntry[];
	uiLeftProject?: UiSlotEntry[];
	uiRunningActions?: UiSlotEntry[];
	uiHistoryActions?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string, target?: { id: string; kind?: string; label?: string }) => void;
	uiSections?: UiSlotEntry[];
	renderPluginSectionBody?: (entry: UiSlotEntry) => ReactNode;
	uiPluginRunning?: PluginPanelGroup[];
	onPluginRunningAction?: (group: PluginPanelGroup, item: PluginPanelItem) => void;
	uiLeftRunning?: UiSlotEntry[];
	uiLeftHistory?: UiSlotEntry[];
	presetNames?: Record<string, string>;
	pathCompletions?: { name: string; path: string; type: "dir" | "file" }[];
	transition?: Pick<WorkspaceTransitionState, "kind" | "target" | "progress"> | null;
	onOpenSandboxModal?: () => void;
	onCreateCli?: (cwd?: string) => void;
}

export interface CategoryTag {
	key: string;
	label: string;
}

export interface SessionMenuTarget {
	id: string;
	kind: "running" | "history" | "section" | "elsewhere";
	label: string;
	owner?: string;
	pseudo?: boolean;

	pinned?: boolean;
}

export type LpWeights = Record<string, number>;

const CHANNEL_PREFIX_RE = /^\[(微信|feishu|飞书|dingtalk|钉钉|wechat|qq|telegram)[^\]]*\]\s*(.*)$/i;

export function channelBadgeLabel(raw: string, t: Translate): string {
	const key = String(raw ?? "").toLowerCase();
	if (key.includes("wechat") || key.includes("微信")) return t("lpChannelWechat");
	if (key.includes("feishu") || key.includes("飞书")) return t("lpChannelFeishu");
	if (key.includes("dingtalk") || key.includes("钉钉")) return t("lpChannelDingtalk");
	return key.toUpperCase();
}

export function categorizeTitle(
	rawTitle: string,
	flags: { fork?: boolean; scheduler?: boolean; tui?: boolean },
	t: Translate,
): { cleanTitle: string; categoryTag: CategoryTag | null } {
	const m = rawTitle.match(CHANNEL_PREFIX_RE);
	if (m) {
		return { cleanTitle: m[2]?.trim() || rawTitle, categoryTag: { key: "wechat", label: channelBadgeLabel(m[1]!, t) } };
	}
	if (flags.fork) return { cleanTitle: rawTitle, categoryTag: { key: "fork", label: t("lpBadgeFork") } };

	if (flags.scheduler) return { cleanTitle: rawTitle, categoryTag: null };
	if (flags.tui) return { cleanTitle: rawTitle, categoryTag: { key: "tui", label: "TUI" } };
	return { cleanTitle: rawTitle, categoryTag: null };
}

export function formatModified(ts: number): string {
	const d = new Date(ts);
	const now = new Date();
	const sameDay = d.toDateString() === now.toDateString();
	if (sameDay) {
		return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	}
	return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function isPinnedRowVisible(
	isCollapsed: boolean,
	block: { kind: "conversation" | "session"; target: { pinned?: boolean } },
): boolean {
	return isCollapsed && block.kind === "session" && Boolean(block.target.pinned);
}

export function isRowUnread(
	effectiveUnreadKeys: ReadonlySet<string> | undefined,
	keys: { id?: string; sessionId?: string; sessionFile?: string; path?: string },
): boolean {
	return matchesUnreadKeys(effectiveUnreadKeys, keys);
}

export { isEditableTarget } from "../../editable-target";

export function rowInlineEntries(...groups: (UiSlotEntry[] | undefined)[]): UiSlotEntry[] {
	return groups.flatMap((group) => group ?? []);
}

export const SESSION_ROWS_DEFAULT = 5;

export const LP_KEEP_MOUNTED_PROJECTS = 8;

export const SESSION_ROWS_STEP = 10;

export const SESSION_LIST_FIRST_PAGE = 20;

export const LS_LP_SIZES = "pi-web-ui:lp-sizes";
export const DEFAULT_LP_WEIGHTS: LpWeights = { projects: 1, groups: 1, convs: 1, sessions: 1 };
export const LP_COLLAPSED_HEADER_PX = 32;
export const PLUGIN_STATUS_KEY = {
	running: "pluginRunStatusRunning",
	done: "pluginRunStatusDone",
	error: "pluginRunStatusError",
} as const;
export const LP_MIN_SECTION_PX = 72;

export function loadLpWeights(): LpWeights {
	try {
		return parseLpWeights(localStorage.getItem(LS_LP_SIZES), DEFAULT_LP_WEIGHTS);
	} catch {
		return { ...DEFAULT_LP_WEIGHTS };
	}
}
