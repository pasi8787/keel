import type {
	ServerMessage,
	UiApprovalPolicyState,
	UiToolPromptOverride,
	BgServer,
} from "../../../../shared/protocol.js";
import type { Conversation } from "../kernel/conversation/index.js";
import type { TransportPort } from "../contracts/ports.js";
import type { BackgroundPort } from "../contracts/background.js";
import type { ScmCommitMessagePort } from "../contracts/scm.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { SlashCommandSinks, SlashCommandsPort } from "../contracts/commands.js";
import type { AttachmentsPort } from "../contracts/attachments.js";
import type { FilesPort } from "../contracts/files.js";
import type { SettingsFramePort } from "../contracts/settings.js";
import type { PromptRenderCapable } from "../contracts/prompt-render.js";
import type { PluginsPort } from "../contracts/plugins.js";
import type { WorkspaceHostPort } from "../contracts/workspace.js";
import type { SandboxPort } from "../contracts/sandbox.js";
import type { NativeCliPort } from "../contracts/native-cli.js";
import type { BotChatPort } from "../contracts/bots.js";
import type { ChatModePort } from "../contracts/goals.js";
import type { PresetTranscriptPort } from "../contracts/presets.js";
import type { ToolInfoPort } from "../contracts/session.js";
import type { QuickAskConversationReadPort } from "../contracts/quick-ask.js";
import type { UiBridgePort } from "../contracts/ui-bridge.js";
import type { EnginePermissionModePort } from "../contracts/engine-extras.js";
import type { MobileNotificationEvent } from "../mobile-notification-events.js";
import type { ServerLang } from "../i18n.js";
import type { ProjectSource } from "../adapters/state/index.js";
import { jobExitNoticeForWakeMode, jobProgressNotice, type BgJobNotice } from "../bg-job-notice.js";
import { chatModeTranscriptOf, type ChatModeTranscript } from "../adapters/sdk/chat-mode.js";
import type { ModelPusher } from "../domains/models/index.js";
import { createHostModelPusher } from "./host-model-pusher.js";
import type { TerminalHost } from "../domains/terminals/index.js";
import { CoreEngineNotReadyError } from "../contracts/core-engine-errors.js";
import { lazyCatalogResolve } from "../domains/tools/lazy-state.js";
import { createSubagentRuntime, type ExternalSubagentBridge, type SubagentRuntime } from "./subagent-runtime.js";
import { buildClientFrames, buildNativeCliPort, type CoreNativeCliSinks } from "./host-frames.js";
export type { CoreNativeCliSinks };
import type { SessionRegistry } from "./session-registry.js";
import type { ClientFrames, ClientRuntime } from "./client-runtime.js";

function approvalPolicyState(conv: Conversation | undefined): UiApprovalPolicyState {
	const policy = conv?.approvalPolicy;
	return {
		...(conv ? { conversationId: conv.id } : {}),
		allowAll: policy?.allowAll ?? false,
		categories: policy ? [...policy.categories.values()] : [],
	};
}

export interface CorePluginsSinks {
	emit(msg: ServerMessage): void;
	isDisposed(): boolean;

	getCwd(): string;
	getLang(): ServerLang;

	reloadSession(): Promise<void>;

	getDisabledPlugins(): readonly string[] | undefined;
	setDisabledPlugins(next: string[]): Promise<void>;
}
export interface CoreFilesSinks {
	emit(msg: ServerMessage): void;
	isDisposed(): boolean;
	getCwd(): string;
	onReadOnlyReject?: (operation: string) => boolean;
	getActiveCwd(): string;
	getLang?: () => ServerLang;
	getUploadMaxBytes?: () => number;
}

export interface CoreWorkspaceSinks {
	getCwd(): string;
}

export interface CoreToolInfoSinks {
	toolPromptOverrides(): Record<string, UiToolPromptOverride> | undefined;
}

export interface CoreEngineExtrasSinks {
	clientId: string;
}

export interface CoreChatModeSinks {
	emit(msg: ServerMessage): void;
	flushSnapshot(): void;
	transcriptOf(conversationId?: string): ChatModeTranscript | undefined;
	ensureTranscript(conversationId?: string): Promise<ChatModeTranscript | undefined>;
	setMode(kind: "plan" | "delegate", enabled: boolean, conversationId?: string): void;
}

export interface CorePresetSinks {
	transcriptOf(conversationId?: string): ChatModeTranscript | undefined;
	ensureTranscript(conversationId?: string): Promise<ChatModeTranscript | undefined>;
}

export interface CoreSandboxSinks {
	emit(msg: ServerMessage): void;
	isDisposed(): boolean;
	getCwd(): string;
	getLang(): ServerLang;
}

export interface CoreBackgroundJobNotice {
	id: string;
	pid: number;
	command: string;
	label: string;
	cwd: string;
	origin?: string;
	since: number;
	logPath: string;

	state: "running" | "exited";
	exitCode: number | null;
	reason?: "exit" | "timeout" | "idle" | "killed" | "spawn-error";
	tail?: string;
}

export interface CoreBackgroundSinks {
	clientId: string;

	getClientId?(): string;
	emit(msg: ServerMessage): void;
	flushSnapshot(): void;
	isDisposed(): boolean;
	getCwd(): string;
	activeConversationId(): string;
	cleanupMinutes(): number;

	pluginTasks?(): BgServer[];

	stopBgTask?(taskId: string): boolean;

	onJobExit?(job: CoreBackgroundJobNotice): void;

	onJobNotify?(job: CoreBackgroundJobNotice): void;
}

export interface CoreSettingsSinks {
	clientId: string;

	emit(msg: ServerMessage): void;

	isClosed(): boolean;
	isDisposed(): boolean;

	getSession(): unknown;

	getSessionOf?(conversationId: string): unknown;
	cwd: string;
	agentDir: string;

	isStreaming(): boolean;

	getApprovalPolicy(): UiApprovalPolicyState;

	lang: { get(): ServerLang; set(next: ServerLang): void };

	replayToolGating?(conversationId?: string): void;

	flushSnapshot?(): void;
}

export interface CoreScmCommitMessageSinks {
	clientId: string;
	getLang(): ServerLang;

	sessionModel(): { provider: string; id: string } | undefined;
}

export interface UiBridgeHostContext {
	activeConversationId: () => string | null;
}

export interface HostFaceFactories {
	settingsFrame?: (sinks: CoreSettingsSinks) => SettingsFramePort & PromptRenderCapable;

	slashCommands?: (sinks: SlashCommandSinks) => SlashCommandsPort;

	attachments?: () => AttachmentsPort;

	files?: (sinks: CoreFilesSinks) => FilesPort;

	scmCommitMessage?: (sinks: CoreScmCommitMessageSinks) => ScmCommitMessagePort;

	workspaceHost?: (sinks: CoreWorkspaceSinks) => WorkspaceHostPort;

	sandbox?: (sinks: CoreSandboxSinks) => SandboxPort;

	background?: (sinks: CoreBackgroundSinks) => BackgroundPort;

	plugins?: (sinks: CorePluginsSinks) => PluginsPort;

	nativeCli?: (sinks: CoreNativeCliSinks) => NativeCliPort;

	bots?: () => BotChatPort;

	chatMode?: (sinks: CoreChatModeSinks) => ChatModePort;

	presetTranscript?: (sinks: CorePresetSinks) => PresetTranscriptPort;

	toolInfo?: (sinks: CoreToolInfoSinks) => ToolInfoPort;

	quickAsk?: () => QuickAskConversationReadPort;

	uiBridge?: (
		clientId: string,
		send?: (msg: ServerMessage) => void,
		context?: UiBridgeHostContext,
	) => UiBridgePort | undefined;

	enginePermissionMode?: (sinks: CoreEngineExtrasSinks) => EnginePermissionModePort;
}

export interface HostFaceDeps extends HostFaceFactories {
	clientId: string;

	cwd: string;

	agentDir: string;
	transport: TransportPort;
	runtime: ClientRuntime;
	sessions: SessionRegistry;
	terminalHost: TerminalHost;
	terminalBash?: import("../contracts/terminal-bash.js").TerminalBashFactory;
	stateStore: SettingsStorePort;
	projectSource: ProjectSource;
	langOf(): ServerLang;
	setLang(next: ServerLang): void;

	isDisposed(): boolean;

	subagentsRegistry?: import("../domains/subagents/registry.js").SubagentRegistry;

	communication?: import("./communication-host.js").CommunicationHostBundle;
	externalSubagents?: ExternalSubagentBridge;
	getRuntimes?: () => Iterable<ClientRuntime>;
	findRuntime?: (clientId: string) => ClientRuntime | undefined;

	applyChatMode(kind: "plan" | "delegate", enabled: boolean, conversationId?: string): void;

	notifyMobile?(event: MobileNotificationEvent): void;

	pluginCommands?(): readonly unknown[];

	pluginTasks?(): BgServer[];

	stopBgTask?(taskId: string): boolean;
}

export interface HostFaces {
	settingsFrame: SettingsFramePort | undefined;
	slashCommands: SlashCommandsPort | undefined;
	attachments: AttachmentsPort | undefined;
	files: FilesPort | undefined;
	scmCommitMessage: ScmCommitMessagePort | undefined;
	plugins: PluginsPort | undefined;
	background: BackgroundPort | undefined;
	sandbox: SandboxPort | undefined;
	workspaceHost: WorkspaceHostPort | undefined;
	nativeCli: NativeCliPort | undefined;
	bots: BotChatPort | undefined;
	chatMode: ChatModePort | undefined;
	presetTranscript: PresetTranscriptPort | undefined;
	toolInfo: ToolInfoPort | undefined;
	quickAsk: QuickAskConversationReadPort | undefined;
	uiBridge: UiBridgePort | undefined;
	enginePermissionMode: EnginePermissionModePort | undefined;
	modelPusher: ModelPusher;
	subagents: SubagentRuntime;

	frames: ClientFrames;

	resolveModel(provider: string, id: string): Promise<unknown | undefined>;
	terminalOf?(conversationId: string, cliCwd?: string): unknown;
	terminalBash?: import("../contracts/terminal-bash.js").TerminalBashFactory;
}

export function createHostFaces(deps: HostFaceDeps): HostFaces {
	const { clientId, cwd, agentDir, transport, runtime, sessions, terminalHost, stateStore, langOf } = deps;

	const chatModeConv = (conversationId?: string): Conversation | undefined =>
		conversationId ? runtime.registry.get(conversationId) : runtime.registry.activeConv();
	const chatMode = deps.chatMode?.({
		emit: (msg) => transport.send(msg),
		flushSnapshot: () => runtime.publisher.request(),
		transcriptOf: (conversationId) => {
			const conv = chatModeConv(conversationId);
			return conv ? chatModeTranscriptOf(sessions.get(conv.id), () => sessions.replayToolGating(conv.id)) : undefined;
		},
		ensureTranscript: async (conversationId) => {
			const conv = chatModeConv(conversationId);
			return conv
				? chatModeTranscriptOf(await sessions.ensure(conv), () => sessions.replayToolGating(conv.id))
				: undefined;
		},
		setMode: (kind, enabled, conversationId) => deps.applyChatMode(kind, enabled, chatModeConv(conversationId)?.id),
	});

	const presetTranscript = deps.presetTranscript?.({
		transcriptOf: (conversationId) => {
			const conv = chatModeConv(conversationId);
			return conv ? chatModeTranscriptOf(sessions.get(conv.id)) : undefined;
		},
		ensureTranscript: async (conversationId) => {
			const conv = chatModeConv(conversationId);
			return conv ? chatModeTranscriptOf(await sessions.ensure(conv)) : undefined;
		},
	});
	const settingsFrame = deps.settingsFrame?.({
		clientId,
		emit: (msg) => transport.send(msg),
		isClosed: () => transport.isClosed(),
		isDisposed: () => deps.isDisposed(),
		getSession: () => {
			const conv = runtime.registry.activeConv();
			const opened = conv ? sessions.get(conv.id) : undefined;
			if (!opened) throw new CoreEngineNotReadyError("settings session");
			return opened.session;
		},
		getSessionOf: (conversationId) => sessions.get(conversationId)?.session,
		replayToolGating: (conversationId) => sessions.replayToolGating(conversationId),
		cwd,
		agentDir,
		isStreaming: () => runtime.streamingCount() > 0,

		getApprovalPolicy: () => approvalPolicyState(runtime.registry.activeConv()),
		lang: { get: () => langOf(), set: (next) => deps.setLang(next) },
	});

	if (settingsFrame?.promptRender) {
		sessions.attachPromptRender({
			port: settingsFrame.promptRender,
			clientId,
			settings: () => stateStore.getSettingsSnapshot(clientId),

			catalog: lazyCatalogResolve,
		});
	}
	const slashCommands = deps.slashCommands?.({
		emit: (msg) => transport.send(msg),
		cwd: () => runtime.registry.activeConv()?.meta.cwd ?? cwd,
		getSession: () => {
			const conv = runtime.registry.activeConv();
			return conv ? sessions.get(conv.id)?.session : undefined;
		},

		...(deps.pluginCommands ? { pluginCommands: () => deps.pluginCommands?.() ?? [] } : {}),
	});
	const fileScope = () => runtime.options.sharedFileScope?.();
	const files = deps.files?.({
		emit: (msg) => transport.send(msg),
		isDisposed: () => deps.isDisposed(),
		getCwd: () => {
			const scope = fileScope();
			return scope?.cwd || runtime.registry.activeConv()?.meta.cwd || cwd;
		},
		getActiveCwd: () => {
			const scope = fileScope();
			return scope?.cwd || runtime.registry.activeConv()?.meta.cwd || cwd;
		},
		onReadOnlyReject: (operation) => {
			if (!fileScope()?.readOnly) return false;
			transport.send({
				type: "notice",
				level: "warning",
				text: "当前为只读共享视图，已拒绝修改其中的文件",
				textEn: "This shared view is read-only; file changes are not allowed.",
			});
			return true;
		},
		getLang: () => langOf(),
	});

	const activeSessionModel = (): { provider: string; id: string } | undefined => {
		const conv = runtime.registry.activeConv();
		const model = conv ? sessions.get(conv.id)?.session.model : undefined;
		const { provider, id } = (model ?? {}) as { provider?: unknown; id?: unknown };
		return typeof provider === "string" && typeof id === "string" && provider && id ? { provider, id } : undefined;
	};

	const scmCommitMessage = deps.scmCommitMessage?.({
		clientId,
		getLang: () => langOf(),
		sessionModel: () => activeSessionModel(),
	});
	const plugins = deps.plugins?.({
		emit: (msg) => transport.send(msg),
		isDisposed: () => deps.isDisposed(),
		getCwd: () => runtime.registry.activeConv()?.meta.cwd ?? cwd,
		getLang: () => langOf(),
		reloadSession: async () => {
			const conv = runtime.registry.activeConv();
			if (!conv || conv.phase === "running") return;
			const opened = sessions.get(conv.id);
			if (opened?.session && typeof (opened.session as any).reload === "function") {
				await (opened.session as any).reload();
			}
		},
		getDisabledPlugins: () => stateStore.getSettingsSnapshot(clientId).disabledPlugins,
		setDisabledPlugins: async (next: string[]) => {
			if (!settingsFrame) throw new CoreEngineNotReadyError("plugins.setDisabledPlugins");
			await settingsFrame.set({ disabledPlugins: next });
		},
	});

	const noteJobEvent = (conversationId: string, notice: BgJobNotice): void => {
		void runtime.noteConversation(conversationId, notice.text, notice).catch(() => {
			if (deps.isDisposed()) return;
			void runtime.noteConversation(conversationId, notice.text).catch(() => {});
		});
	};
	const background = deps.background?.({
		clientId,
		getClientId: () => runtime.clientId,
		emit: (msg) => transport.send(msg),
		flushSnapshot: () => runtime.publisher.request(),
		isDisposed: () => deps.isDisposed(),
		getCwd: () => runtime.registry.activeConv()?.meta.cwd ?? cwd,
		activeConversationId: () => runtime.registry.activeId(),
		cleanupMinutes: () => stateStore.getSettings(clientId).bgAutoCleanupMin ?? 0,

		...(deps.pluginTasks ? { pluginTasks: () => deps.pluginTasks?.() ?? [] } : {}),
		...(deps.stopBgTask ? { stopBgTask: (taskId: string) => deps.stopBgTask?.(taskId) ?? false } : {}),
		onJobExit: (job) => {
			if (!job.origin || deps.isDisposed()) return;
			const mode = stateStore.getSettingsSnapshot(clientId).bgTaskWakeMode;
			noteJobEvent(job.origin, jobExitNoticeForWakeMode(job, job.tail, mode));
		},
		onJobNotify: (job) => {
			if (!job.origin || deps.isDisposed()) return;
			const elapsed = Math.max(1, Math.round((Date.now() - job.since) / 1000));
			const notice = jobProgressNotice(job, elapsed, job.tail);
			noteJobEvent(job.origin, notice);
		},
	});

	const sandbox = deps.sandbox?.({
		emit: (msg) => transport.send(msg),
		isDisposed: () => deps.isDisposed(),
		getCwd: () => runtime.registry.activeConv()?.meta.cwd ?? runtime.cwd,
		getLang: () => langOf(),
	});
	const rawWorkspaceHost = deps.workspaceHost?.({ getCwd: () => runtime.cwd });
	const workspaceHost = rawWorkspaceHost
		? {
				...rawWorkspaceHost,
				onChanged: async (nextCwd: string, roots: readonly string[]) => {
					if (nextCwd && typeof stateStore.remember === "function") {
						try {
							stateStore.remember(runtime.clientId, nextCwd, { promote: false });
						} catch {}
					}
					return await rawWorkspaceHost.onChanged?.(nextCwd, roots);
				},
			}
		: undefined;

	const toolInfo = deps.toolInfo?.({
		toolPromptOverrides: () => stateStore.getSettingsSnapshot(clientId).toolPromptOverrides,
	});

	const quickAsk = deps.quickAsk?.();

	const uiBridge = deps.uiBridge?.(clientId, (msg) => transport.send(msg), {
		activeConversationId: () => runtime.registry.activeId() || null,
	});

	const enginePermissionMode = deps.enginePermissionMode?.({ clientId });
	const modelPusher = createHostModelPusher(transport, agentDir, runtime, sessions);
	const subagents = createSubagentRuntime({
		runtime,
		sessions,
		now: () => Date.now(),
		...(deps.communication ? { communication: deps.communication } : {}),
		...(deps.subagentsRegistry ? { registry: deps.subagentsRegistry } : {}),
		...(deps.externalSubagents ? { externalSubagents: deps.externalSubagents } : {}),
		...(deps.getRuntimes ? { getRuntimes: deps.getRuntimes } : {}),
		...(deps.findRuntime ? { findRuntime: deps.findRuntime } : {}),
	});
	const frames = buildClientFrames({
		transport,
		stateStore,
		clientId,
		runtime,
		projectSource: deps.projectSource,
		modelPusher,
	});
	(frames as ClientFrames & { bindSettingsPush?: (push: (() => void) | undefined) => void }).bindSettingsPush?.(
		settingsFrame ? () => settingsFrame.push() : undefined,
	);
	runtime.attachFrames(frames);

	const nativeCli = buildNativeCliPort({
		factory: deps.nativeCli,
		terminalHost,
		cwd,
		transport,
		runtime,
		frames,
		stateStore,
		clientId,
		activeSessionModel,
		notifyMobile: deps.notifyMobile,
	});
	const bots = deps.bots?.();
	const attachments = deps.attachments?.();
	return {
		settingsFrame,
		slashCommands,
		attachments,
		files,
		scmCommitMessage,
		plugins,
		background,
		sandbox,
		workspaceHost,
		nativeCli,
		bots,
		chatMode,
		presetTranscript,
		toolInfo,
		quickAsk,
		uiBridge,
		enginePermissionMode,
		modelPusher,
		subagents,
		frames,
		resolveModel: (provider, id) => modelPusher.getModel(provider, id),
		terminalOf: (conversationId: string, cliCwd?: string) => terminalHost.managerFor(conversationId, cliCwd ?? cwd),
		...(deps.terminalBash ? { terminalBash: deps.terminalBash } : {}),
	};
}
