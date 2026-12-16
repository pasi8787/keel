import type { ServerMessage } from "../../../../shared/protocol.js";
import type { ModelAdminPort, ModelAdminSinks } from "../contracts/model-admin.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { PluginToolSyncPort } from "../contracts/plugin.js";
import type { WorktreePort } from "../contracts/worktree.js";
import type { RemoteSdkOperationsFactory } from "../contracts/remote-ops.js";
import type { GoalRunPort } from "../contracts/goals.js";
import type { GoalRunSinks } from "../domains/goals/index.js";
import type { ServerLang } from "../i18n.js";
import type { HostFaceFactories } from "./host-faces.js";
import type { ExternalSubagentBridge } from "./subagent-runtime.js";
import type { Conversation } from "../kernel/conversation/index.js";
import type { TerminalManagerLike } from "../engine-service.js";
import type { CoreMcpProjectsPort } from "../contracts/plugins.js";
import type { LspPort } from "../contracts/lsp.js";
import type { HostToolPorts } from "../contracts/host-tools.js";

export type {
	CoreBackgroundSinks,
	CoreChatModeSinks,
	CoreEngineExtrasSinks,
	CoreFilesSinks,
	CoreNativeCliSinks,
	CorePluginsSinks,
	CoreSandboxSinks,
	CoreScmCommitMessageSinks,
	CoreSettingsSinks,
	CoreWorkspaceSinks,
	HostFaceDeps,
	HostFaceFactories,
	HostFaces,
} from "./host-faces.js";

export interface CoreEngineOptions extends HostFaceFactories {
	retainEvidence?: (
		clientId: string,
		conversation: Conversation,
	) => Partial<import("../domains/sessions/retain.js").DisplaceRetainFacts>;

	cancelDiscardedSchedules?: (input: import("../domains/turns/index.js").CancelDiscardedInput) => Promise<void>;

	lsp?: LspPort;

	hostTools?: HostToolPorts;

	headlessPageCall?: import("../contracts/page.js").PageCallFn;
	/** 审批决策审计（#722）：宿主注入的单源写者，透传给内置/宿主两条闸路；缺省 = 不落审计。 */
	onAudit?: import("../approval-audit.js").ToolAuditRecordFn;
	version: string;
	attach?: boolean;
	agentDir?: string;

	onClientAdopted?(oldId: string, newId: string): void;

	externalSubagents?: ExternalSubagentBridge;

	externalParallelPeers?: (
		cwd: string,
		excludeConvId?: string,
		excludeClientId?: string,
	) => Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }>;

	stateStore: SettingsStorePort;

	modelAdmin?: (sinks: ModelAdminSinks) => ModelAdminPort;

	worktree?: () => WorktreePort;

	terminalManager?: (input: {
		emit: (msg: ServerMessage) => void;
		cwd: () => string;
		lang: () => ServerLang;
	}) => TerminalManagerLike;

	terminalBash?: import("../contracts/terminal-bash.js").TerminalBashFactory;

	commandsPathOf?: (workspaceRoot: string) => string;

	goalRun?: (sinks: GoalRunSinks) => GoalRunPort;

	remoteOpsOf?: RemoteSdkOperationsFactory;

	onSessionModelChanged?: (clientId: string, conversationId: string) => void;

	pluginToolSync?: () => PluginToolSyncPort | undefined;

	conversationDelivery?: import("../conversation-delivery.js").ConversationDeliveryPort;

	mcpProjects?: () => CoreMcpProjectsPort | undefined;

	compactionMarker?: import("./session-compaction.js").CompactionMarkerPort;

	pendingCheckpoint?: import("./manual-compaction.js").PendingCheckpointStorePort;

	markers?: (sinks: TurnMarkerSinks) => TurnMarkerPort | undefined;
}

export interface TurnMarkerSinks {
	clientId: string;
	emit: (msg: ServerMessage) => void;
	isDisposed: () => boolean;
	lang: () => ServerLang;
}

export interface TurnMarkerPort {
	onTurnSettled(conversationId: string, textOf: () => string): void;

	actionsOf?(conversationId: string): import("../../../../shared/protocol.js").UiActionSuggestion[] | null;

	dispose?(): void;
}
