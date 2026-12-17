import {
	applyBotToolGate,
	botToolGateHostOf,
	DEFAULT_AGENT_PRESET,
	DEFAULT_PERMISSION_PRESET,
	resolveToolLoadout,
	type ChatModeState,
	type PresetState,
} from "../domains/tools/index.js";
import { createProjectMemory } from "../domains/models/index.js";
import { withChatModeGates } from "../adapters/sdk/chat-mode.js";
import { createAskQuestionTool } from "../adapters/tools/ask-question.js";
import { createGuardedBuiltinTools } from "../adapters/tools/guarded.js";
import { makeBgTaskTool } from "../adapters/tools/bg-task.js";
import { makePatchTool } from "../adapters/tools/patch.js";
import { makeBrowserPageTool } from "../browser-page-tool.js";
import type { PageCallFn } from "../contracts/page.js";
import { wrapPatchToolWithPermission, type AskApprovalFn, type ToolGuardHook } from "../tool-guards.js";
import { approvalSuppressionReason } from "../tool-approval.js";
import { DEFAULT_APPROVAL_RULES } from "../approval-rules.js";
import type { ToolAuditRecordFn } from "../approval-audit.js";
import { LOAD_TOOLS_TOOL_NAME } from "../tool-names.js";
import type { BashKills } from "../domains/background/index.js";
import { terminalBashOption } from "./terminal-bash-wiring.js";
import { gateConversationPreset } from "./preset-handlers.js";
import { subscribePluginSessionEvents } from "./plugin-engine-hooks.js";
import {
	bindSessionFileWithNotice,
	interruptedCompactionNotice,
	subscribeSessionCompactionAndRetry,
} from "./session-compaction.js";
import { createToolGating } from "./tool-gating.js";
import { createSessionGatingRefresh } from "./session-gating-refresh.js";
import { hasManualCompaction, restorePendingCheckpointNotice, takePendingCheckpoint } from "./manual-compaction.js";
import { compactionKeysChanged, gatingKeysChanged, pluginKeysChanged } from "./engine-sessions-settings-keys.js";
import { SessionRegistry } from "./session-registry.js";
import { resolveWorkspaceSessionDir } from "../remote-workspace.js";
import type { OpenedSession } from "../adapters/sdk/session-opener.js";
import type { Conversation } from "../kernel/conversation/index.js";
import type { BotChatPort, BotChatSessionEntry } from "../contracts/bots.js";
import type { TransportPort } from "../contracts/ports.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { RemoteSdkOperationsFactory } from "../contracts/remote-ops.js";
import type { SubagentRuntime } from "./subagent-runtime.js";
import type { HostFaces } from "./host-faces.js";
import { restoreTranscriptTitle } from "./host-frames.js";
import { restoreSubagentLink } from "../subagent-link.js";
import { restoreChannel } from "../channel-marker.js";
import { restoreAgentProfile, syncAgentProfileMarker } from "../agent-profile.js";
import type { ClientRuntime } from "./client-runtime.js";
import type { PluginToolsBinder } from "./plugin-tools-binder.js";
import type { PluginAgentToolFilter } from "../adapters/tools/plugin-agent-tools.js";
import type { PluginRunEvent, PluginToolEvent } from "../contracts/plugin.js";
import type { LspPort } from "../contracts/lsp.js";
import type { HostToolPorts } from "../contracts/host-tools.js";
import { sessionHostToolsOf } from "./session-tool-mounts.js";
import { formatPlanSummary } from "../domains/goals/plan-store.js";
import type { CommunicationHostBundle } from "./communication-host.js";
import type { TranscriptClaims } from "./transcript-claims.js";
import { hostOwnedToolsOf, hostToolMountContext } from "./host-tool-mounts.js";
import { normalizeAllowRoots } from "../settings-normalize.js";
import { routePageCall, routePhoneCall } from "./host-call-routing.js";
export interface EngineSessionDeps {
	agentDir: string;
	cwd: string;
	clientId: string;
	stateStore: SettingsStorePort;
	chatModes: ChatModeState;
	presets: PresetState;
	bashKills: BashKills;
	subagents?: () => SubagentRuntime | undefined;
	askWaiter: ReturnType<typeof import("../domains/interactions/index.js").createAskUserWaiter>;
	findAskWaiter?: (
		clientId: string,
	) => ReturnType<typeof import("../domains/interactions/index.js").createAskUserWaiter> | undefined;
	findRuntime?: (clientId: string) => ClientRuntime | undefined;
	hasClientSocket?: (clientId: string) => boolean;
	fallbackPageCall?: PageCallFn;
	approvalWaiter: ReturnType<typeof import("../domains/interactions/index.js").createApprovalWaiter>;
	findApprovalWaiter?: (
		clientId: string,
	) => ReturnType<typeof import("../domains/interactions/index.js").createApprovalWaiter> | undefined;
	transport: TransportPort;
	pluginTools: PluginToolsBinder;
	pluginToolFilter(clientId: string, conv: Conversation): PluginAgentToolFilter;
	toolGuard?: () => ToolGuardHook | undefined;
	/** 审批决策审计（#722）：宿主注入的单源写者，内置/宿主两条闸路共用；缺省 = 不落审计。 */
	onAudit?: ToolAuditRecordFn;
	remoteOpsOf?: RemoteSdkOperationsFactory;
	langOf(clientId: string): string;

	lsp?: LspPort;

	hostTools?: HostToolPorts;

	communication?: CommunicationHostBundle;
	mcpProjects?: () => { retain(cwd: string): () => void; prepare(cwd: string): Promise<unknown> } | undefined;

	compactionMarker?: import("./session-compaction.js").CompactionMarkerPort;

	pendingCheckpoint?: import("./manual-compaction.js").PendingCheckpointStorePort;
	bots?: () => BotChatPort | undefined;
	getRuntime(): ClientRuntime;
	getFaces(): HostFaces;
	claims?: TranscriptClaims;
	onToolEvent?(ev: PluginToolEvent): void;
	onRunEvent?(ev: PluginRunEvent): void;
}

interface RegistryResourceMaps {
	clientId: string;
	mcpReleases: Map<string, () => void>;
	unsubscribers: Map<string, () => void>;
	jitUnsubscribers: Map<string, () => void>;
	forgetPluginTools(conversationId: string): void;
}
const registryResources = new WeakMap<SessionRegistry, RegistryResourceMaps>();
export function createEngineSessionRegistry(deps: EngineSessionDeps): SessionRegistry {
	const mcpReleases = new Map<string, () => void>();
	const unsubscribers = new Map<string, () => void>();

	const jitUnsubscribers = new Map<string, () => void>();

	const askApprovalFor = (conv: Conversation): AskApprovalFn => {
		return async (_toolCallId, toolName, params, reason, reasonEn, _conversationId, category, hits, signal) => {
			if (approvalSuppressionReason(conv.approvalPolicy, true, category?.id, toolName, params) !== null) {
				return { decision: "approve" };
			}
			const currentClientId = conv.meta.clientId;
			const targetWaiter =
				(typeof currentClientId === "string" && currentClientId.length > 0
					? deps.findApprovalWaiter?.(currentClientId)
					: undefined) ?? deps.approvalWaiter;

			let argsText: string | undefined;
			try {
				argsText = params !== undefined ? JSON.stringify(params) : undefined;
			} catch {}
			deps.onRunEvent?.({
				type: "approval_request",
				conversationId: conv.id,
				clientId: typeof currentClientId === "string" && currentClientId ? currentClientId : deps.clientId,
				...(conv.meta.sessionFile ? { sessionId: conv.meta.sessionFile, sessionFile: conv.meta.sessionFile } : {}),
				toolCallId: _toolCallId,
				toolName,
				...(argsText ? { argsText } : {}),
				...(reason !== undefined ? { reason } : reasonEn !== undefined ? { reason: reasonEn } : {}),
				at: Date.now(),
			});
			return targetWaiter.request({
				conversationId: conv.id,
				toolName,
				params,

				...(reason !== undefined ? { reason } : reasonEn !== undefined ? { reason: reasonEn } : {}),
				...(reasonEn !== undefined ? { reasonEn } : {}),
				...(category ? { category } : {}),
				...(hits && hits.length > 0 ? { hits } : {}),
				...(signal ? { signal } : {}),
			});
		};
	};

	const isApprovalEnabled = (): boolean =>
		deps.stateStore.getSettingsSnapshot(deps.clientId).toolApprovalEnabled !== false;

	const getApprovalRules = () => deps.getFaces().settingsFrame?.approvalRules?.();

	const resumeAgentPreset = (conv: Conversation, opened: OpenedSession): void => {
		const preset = deps.presets.agentPresetOf(conv.id);
		if (!preset || preset === DEFAULT_AGENT_PRESET) return;
		gateConversationPreset({
			session: opened.session,
			preset,
			settings: deps.stateStore.getSettingsSnapshot(deps.clientId),
			modes: {
				planMode: deps.chatModes.planModeOf(conv.id),
				delegateMode: deps.chatModes.delegateModeOf(conv.id),
			},
		});
	};

	const botFaceOf = (conv: Conversation) => {
		const current = conv.meta.clientId;
		const targetClientId = typeof current === "string" && current.length > 0 ? current : deps.clientId;
		return deps.bots?.()?.toolFace?.({
			clientId: targetClientId,
			...(conv.meta.kind === "bot" && conv.meta.botId ? { botId: conv.meta.botId } : {}),
		});
	};

	const gateBotTools = (conv: Conversation, opened: OpenedSession): void => {
		const face = botFaceOf(conv);
		if (!face) return;
		const host = botToolGateHostOf(opened.session);
		if (!host) return;
		applyBotToolGate({ host, face });
	};

	const restoreProjectMemory = async (conv: Conversation, opened: OpenedSession): Promise<void> => {
		const runtime = deps.getRuntime();
		const memory = runtime.options.modelMemory;
		if (!memory) return;

		const owner = conv.meta.clientId;
		const clientId = typeof owner === "string" && owner.length > 0 ? owner : deps.clientId;
		const admin = runtime.options.modelAdmin;
		const project = createProjectMemory({ clientId, memory, ...(admin ? { admin } : {}) });
		try {
			await project.restoreKeysForProject(conv.meta.cwd);

			if (conv.meta.kind === "user") {
				await project.restoreModelForProject({
					cwd: conv.meta.cwd,
					session: opened.session,
					resolveModel: deps.getFaces().resolveModel,
					onModelChanged: () => runtime.options.onSessionModelChanged?.(conv.id),
				});
			}
		} catch {}

		if (runtime.isDisposed() || conv.phase === "retired") return;
		runtime.publisher.request();
	};

	const routing = {
		findRuntime: deps.findRuntime,
		hasClientSocket: deps.hasClientSocket,
		fallbackPageCall: deps.fallbackPageCall,
		runtime: () => deps.getRuntime(),
	};
	const pageCallOf = (conv: Conversation): PageCallFn => routePageCall(conv, routing);

	// 用户自存的额外审批安全根：只能经 `getApprovalExtraRoots` 进审批规则求值，
	// 绝不进 `getRoots`（那是工具层边界，workspace-write-never 硬门认它）。
	const approvalExtraRoots = (conv: Conversation): string[] =>
		normalizeAllowRoots(deps.stateStore.getSettingsSnapshot(conv.meta.clientId ?? deps.clientId).allowRoots);

	const hostOwnedTools = (conv: Conversation): unknown[] =>
		hostOwnedToolsOf({
			conv,
			lsp: deps.lsp,
			hostTools: deps.hostTools,
			agentBotTool: deps.bots?.()?.creationTool,
			isBotFace: Boolean(botFaceOf(conv)),
			lang: () => deps.langOf(deps.clientId),
			pageCall: pageCallOf(conv),
			phoneCall: routePhoneCall(conv, routing),
			askApproval: askApprovalFor(conv),
			// 审批门由规则引擎自己判（不做只读/动作分类）：没接 settingsFrame 时也回退内置规则，
			// 漏接 = `builtin.worktree.outside-workspace` 这类内置规则永远不触发。
			getRoots: () => [...deps.getRuntime().roots],
			getApprovalExtraRoots: () => approvalExtraRoots(conv),
			getRules: () => (isApprovalEnabled() ? (getApprovalRules() ?? DEFAULT_APPROVAL_RULES) : []),
			onAudit: deps.onAudit,
		});

	const turnContextFor = (conv: Conversation) => {
		const make = deps.hostTools?.claimReminder;
		if (!make || botFaceOf(conv)) return undefined;
		return make({
			...hostToolMountContext({ conv, lang: () => deps.langOf(deps.clientId) }),
			title: conv.meta.title,
		});
	};

	return createRegistry();

	function createRegistry(): SessionRegistry {
		let registry: SessionRegistry | undefined;
		const sessionTools = (conv: Conversation): unknown[] =>
			sessionHostToolsOf({
				conv,
				isBotFace: Boolean(botFaceOf(conv)),
				lang: () => deps.langOf(deps.clientId),
				hostTools: deps.hostTools,
				communication: deps.communication,
				...(deps.pendingCheckpoint ? { pendingCheckpoint: deps.pendingCheckpoint } : {}),
				messages: () => registry?.get(conv.id)?.session.messages ?? [],
				updatePlan: (steps, activeStepId) =>
					deps.getRuntime().handlers().updatePlan?.(steps, activeStepId, conv.id) ?? null,
				describePlan: formatPlanSummary,
			});
		const gating = createToolGating({
			clientId: deps.clientId,
			stateStore: deps.stateStore,
			presets: deps.presets,
			chatModes: deps.chatModes,
			langOf: deps.langOf,
			flush: () => deps.getRuntime().publisher.request(),
			sessionOf: (conversationId) => registry?.get(conversationId)?.session,
		});
		const gatingRefresh = createSessionGatingRefresh({
			clientId: deps.clientId,
			pluginTools: deps.pluginTools,
			pluginToolFilter: (cid, conv) => deps.pluginToolFilter(cid, conv),
			gating,
			getRuntime: () => deps.getRuntime(),
			sessionOf: (conversationId) => registry?.get(conversationId)?.session,
			botFaceOf: (conv) => Boolean(botFaceOf(conv)),
		});

		const unsubscribeSettings = deps.stateStore.subscribeSettings((change) => {
			const opened = registry;
			if (!opened) return;
			if (compactionKeysChanged(change.before, change.settings)) {
				const settingsFrame = deps.getFaces().settingsFrame;
				for (const conv of deps.getRuntime().registry.list()) {
					const session = opened.get(conv.id)?.session;
					if (session) settingsFrame?.applyCompactionOverrides?.(session);
				}
			}
			if (!gatingKeysChanged(change.before, change.settings)) return;
			const syncPlugins = pluginKeysChanged(change.before, change.settings);
			gatingRefresh.applySettings(syncPlugins);
		});
		const created = (registry = new SessionRegistry({
			agentDir: deps.agentDir,
			dataDir: deps.stateStore.dataDir,
			clientId: deps.clientId,
			claims: deps.claims,
			turnContextFor,

			uiContextOf: (conv) =>
				deps.getFaces().uiBridge?.uiContextFor(conv.meta.kind === "subagent" ? undefined : conv.id),

			toolsFor: () => {
				const inventory = resolveToolLoadout({ switches: { disabledAgentTools: [] } }).tools;
				return gating.lazyOn() ? [...inventory, LOAD_TOOLS_TOOL_NAME] : inventory;
			},
			customToolsFor: (conv) => [
				...withChatModeGates(
					[
						createAskQuestionTool({
							waiter: {
								askUser: (questions, signal) => {
									const currentClientId = conv.meta.clientId;
									const targetWaiter =
										(typeof currentClientId === "string" && currentClientId.length > 0
											? deps.findAskWaiter?.(currentClientId)
											: undefined) ?? deps.askWaiter;
									return targetWaiter.askUser(questions, signal, conv.id);
								},
							},
							conversationId: conv.id,
						}),
						...(deps.subagents?.() ? [deps.subagents()!.toolFor(() => conv.id)] : []),
						...sessionTools(conv),

						makeBrowserPageTool({ pageCall: pageCallOf(conv), lang: () => deps.langOf(deps.clientId) }, conv.id),
						...(() => {
							try {
								const mgr = deps.getFaces().terminalOf?.(conv.id, conv.meta.cwd) as
									{ persistentTools?: (cwd: string, lang?: () => string) => unknown[] } | undefined;
								return mgr?.persistentTools?.(conv.meta.cwd, () => deps.langOf(deps.clientId)) ?? [];
							} catch {
								return [];
							}
						})(),
						...createGuardedBuiltinTools({
							cwd: resolveWorkspaceSessionDir(deps.stateStore.dataDir, conv.meta.cwd),
							...(deps.remoteOpsOf ? { remoteOpsOf: deps.remoteOpsOf } : {}),
							getLang: () => deps.langOf(deps.clientId),
							getRules: getApprovalRules,
							getRoots: () => deps.stateStore.getWorkspaceRoots(conv.meta.clientId ?? deps.clientId, conv.meta.cwd),
							getApprovalExtraRoots: () => approvalExtraRoots(conv),
							isApprovalEnabled,
							conversationId: () => conv.id,
							bashKills: deps.bashKills,
							background: () => deps.getFaces().background,
							guard: deps.toolGuard,
							askApproval: askApprovalFor(conv),
							onAudit: deps.onAudit,
							...terminalBashOption(deps, conv, resolveWorkspaceSessionDir(deps.stateStore.dataDir, conv.meta.cwd)),
						}),

						...(deps.hostTools?.editTool
							? [
									deps.hostTools.editTool(
										hostToolMountContext({
											conv,
											lang: () => deps.langOf(deps.clientId),
											askApproval: askApprovalFor(conv),
										}),
									),
								]
							: []),
						makeBgTaskTool({ background: () => deps.getFaces().background, conversation: () => conv.id }),

						wrapPatchToolWithPermission(
							makePatchTool({
								cwd: conv.meta.cwd,
								lang: () => deps.langOf(deps.clientId),

								...(deps.lsp?.liveDiagnostics ? { liveDiagnostics: deps.lsp.liveDiagnostics } : {}),
							}),
							conv.meta.cwd,
							() =>
								deps.presets.permissionOf(conv.id) ??
								deps.stateStore.getSettingsSnapshot(deps.clientId).defaultPermissionPreset ??
								DEFAULT_PERMISSION_PRESET,
							() => [...deps.getRuntime().roots],
							() => deps.langOf(deps.clientId),
							askApprovalFor(conv),
							() => conv.id,
							getApprovalRules,
							isApprovalEnabled,
							() => approvalExtraRoots(conv),
							deps.onAudit,
						),

						...hostOwnedTools(conv),
						...deps.pluginTools.defsFor(deps.clientId, conv.id, deps.pluginToolFilter(deps.clientId, conv)),
					],
					{
						planMode: () => deps.chatModes.planModeOf(conv.id),
						delegateMode: () => deps.chatModes.delegateModeOf(conv.id),
						getLang: () => deps.langOf(deps.clientId),
						readOnlyContext: () => {
							const s = deps.stateStore.getSettingsSnapshot(deps.clientId);
							return {
								trustedReadOnlyTools: s.trustedReadOnlyTools?.length ? new Set(s.trustedReadOnlyTools) : undefined,
								trustedReadOnlyPlugins: s.trustedReadOnlyPlugins?.length
									? new Set(s.trustedReadOnlyPlugins)
									: undefined,
							};
						},
					},
				),

				...(gating.lazyOn() ? [gating.loadToolsToolFor(conv)] : []),

				...(botFaceOf(conv)?.tools() ?? []),
			],

			replayToolGating: (conversationId) => {
				gatingRefresh.replayToolGating(conversationId);
			},
			onCloseAll: () => unsubscribeSettings(),
			botSessionDir: (botId) => deps.bots?.()?.sessionDir?.(botId),
			bindBotSession: async (conv, opened) => {
				const bots = deps.bots?.();
				if (!bots?.bindTranscriptSession) return;
				const curModel = opened.session.model as { provider?: string; id?: string } | undefined;
				const curModelStr = curModel?.provider && curModel?.id ? `${curModel.provider}/${curModel.id}` : undefined;
				const fallbackModel =
					deps.stateStore.getDefaultModel?.("pi") ??
					deps.stateStore.getProjectModel?.(deps.clientId, conv.meta.cwd, "pi") ??
					curModelStr;
				const binding = await bots.bindTranscriptSession({
					botId: conv.meta.botId,
					cwd: conv.meta.cwd,
					fallbackModel,
					entries: (opened.getEntries?.() ?? []) as readonly BotChatSessionEntry[],
					appendCustomEntry: (type, data) => opened.appendCustomEntry?.(type, data),
				});
				if (binding.bot) {
					conv.setBot(binding.bot.id, binding.bot.name);
				}
				if (binding.readOnly) {
					conv.setReadOnly(true);
				}
				if (binding.warningNotice) {
					deps.transport.send({
						type: "notice",
						level: "warning",
						text: binding.warningNotice.text,
						textEn: binding.warningNotice.textEn,
					});
				}
				if (binding.model && opened.session.setModel) {
					try {
						if (curModel?.provider !== binding.model.provider || curModel?.id !== binding.model.modelId) {
							const modelObj = await deps.getFaces().resolveModel(binding.model.provider, binding.model.modelId);
							if (modelObj) {
								await opened.session.setModel(modelObj);
							}
						}
					} catch {}
				}
			},
			prepare: async (conv) => {
				const release = deps.mcpProjects?.()?.retain(conv.meta.cwd);
				if (release) mcpReleases.set(conv.id, release);
				await deps.mcpProjects?.()?.prepare(conv.meta.cwd);
				if (conv.meta.kind !== "bot" && conv.meta.sessionFile) {
					const bound = deps.bots?.()?.resolveTranscriptBot?.(conv.meta.sessionFile);
					if (bound?.id) conv.setBot(bound.id);
				}
				if (conv.meta.kind === "bot" && conv.meta.botId) {
					await deps.bots?.()?.prepareChat?.(conv.meta.botId);
				}
			},
			onOpened: (conv, opened) => {
				const runtime = deps.getRuntime();
				const faces = deps.getFaces();
				const sessionFile = opened.sessionFile ?? conv.meta.sessionFile;

				restoreSubagentLink(conv, opened);
				restoreChannel(conv, opened);
				restoreAgentProfile(conv, opened);
				syncAgentProfileMarker(conv, opened);
				restoreTranscriptTitle(conv, opened.title);

				const interruptedNotice = interruptedCompactionNotice(deps.compactionMarker, sessionFile);
				if (interruptedNotice && !deps.transport.isClosed()) deps.transport.send(interruptedNotice);
				runtime.noteSessionFile(opened.sessionFile, conv.meta.cwd);
				faces.settingsFrame?.applySessionOverrides?.(opened.session);
				wrapSessionReloadOverrides(opened.session, () =>
					deps.getFaces().settingsFrame?.applySessionOverrides?.(opened.session),
				);

				const restoredNotice = restorePendingCheckpointNotice(conv, sessionFile, deps.pendingCheckpoint);
				if (restoredNotice && !deps.transport.isClosed()) {
					deps.transport.send({ type: "notice", level: "info", ...restoredNotice });
				}

				faces.settingsFrame?.installCompactionPatch?.(opened.session, {
					takeProvidedSummary: () => takePendingCheckpoint(conv, deps.pendingCheckpoint),
					isCheckpointPending: () => hasManualCompaction(conv),
					onAutoCompactionFailure: (info) => {
						if (deps.transport.isClosed()) return;
						const secs = Math.max(1, Math.round(info.cooldownMs / 1000));
						deps.transport.send({
							type: "notice",
							level: info.suspended ? "error" : "warning",
							text: info.suspended
								? `自动压缩连续失败 ${info.consecutiveFailures} 次（${info.error}），已暂停自动阈值压缩以避免重复消耗额度；可手动执行 /compact 或切换模型恢复。`
								: `自动压缩失败（${info.error}），${secs} 秒内不会自动重试。`,
							textEn: info.suspended
								? `Auto-compaction failed ${info.consecutiveFailures} times in a row (${info.error}); automatic threshold compaction is paused to prevent repeated charges. Run /compact or switch models to resume.`
								: `Auto-compaction failed (${info.error}); cooling down for ${secs}s before retrying.`,
						});
					},
				});
				faces.chatMode?.restore?.(conv.id);
				deps.presets.setPermission(conv.id, faces.presetTranscript?.readPermission?.(conv.id));
				resumeAgentPreset(conv, opened);

				gateBotTools(conv, opened);

				if (!botFaceOf(conv)) gating.replay(conv, opened.session);

				const jitUnsubscribe = opened.session.subscribe?.((event) => {
					const ev = event as { type?: string; toolName?: string } | undefined;
					if (ev?.type === "agent_start") {
						gatingRefresh.onAgentStart(conv, opened.session);
						return;
					}
					if (ev?.type !== "tool_execution_start" || typeof ev.toolName !== "string") return;
					gatingRefresh.onToolStart(conv, opened.session, ev.toolName);
				});
				if (jitUnsubscribe) jitUnsubscribers.set(conv.id, jitUnsubscribe);

				const projectMemoryRestore = restoreProjectMemory(conv, opened);
				const requestOwnerPublish = () => {
					const cid = conv.meta.clientId;
					(typeof cid === "string" && cid.length > 0
						? (deps.findRuntime?.(cid) ?? runtime)
						: runtime
					).publisher.request();
				};
				const offPlugin = subscribePluginSessionEvents({
					session: opened.session,
					conv,
					clientId: deps.clientId,
					sessionId: opened.sessionId,
					onChange: requestOwnerPublish,
					onToolEvent: (ev) => deps.onToolEvent?.(ev),
					onRunEvent: (ev) => deps.onRunEvent?.(ev),
				});

				const offCompaction = subscribeSessionCompactionAndRetry({
					session: opened.session,
					conv,
					sessionFile,
					compactionMarker: deps.compactionMarker,
					trackToolEvent: (event) => runtime.turns.trackToolEvent(conv.id, event),
					requestPublish: () => runtime.publisher.request(),
					requestOwnerPublish,
					drainParkedPrompts: () => void runtime.drainParkedPrompts(conv.id),
				});

				const offInfoChanged = opened.session?.subscribe?.((event: unknown) => {
					if (!event || typeof event !== "object") return;
					const type = (event as { type?: string }).type;
					if (type !== "session_info_changed") return;
					const name =
						typeof (event as { name?: unknown }).name === "string" ? (event as { name: string }).name.trim() : "";
					if (!name) return;
					conv.rename(name);
					runtime.publisher.request();
					void runtime.optionalFrames()?.refreshSessions?.();
				});
				unsubscribers.set(conv.id, () => {
					offPlugin();
					offCompaction?.();
					if (typeof offInfoChanged === "function") offInfoChanged();
				});
				return projectMemoryRestore;
			},
			onClosed: (conversationId) => {
				gatingRefresh.onClosed(conversationId);
				for (const m of [mcpReleases, jitUnsubscribers, unsubscribers]) {
					m.get(conversationId)?.();
					m.delete(conversationId);
				}
				deps.pluginTools.forget(deps.clientId, conversationId);

				deps.getFaces().uiBridge?.releaseConversation?.(conversationId);
			},
			onTransferred: (other, sourceId, targetId) => {
				const src = registryResources.get(other);
				if (!src) return;
				gatingRefresh.onTransfer(sourceId, targetId);
				for (const [from, to] of [
					[src.mcpReleases, mcpReleases],
					[src.jitUnsubscribers, jitUnsubscribers],
					[src.unsubscribers, unsubscribers],
				] as const) {
					const fn = from.get(sourceId);
					if (fn) {
						from.delete(sourceId);
						to.set(targetId, fn);
					}
				}
				src.forgetPluginTools(sourceId);

				deps.getFaces().uiBridge?.transferConversation?.(sourceId, targetId);
			},
			onSessionFile: (conv, sessionFile) =>
				bindSessionFileWithNotice(deps.getRuntime().registry, deps.transport, conv, sessionFile),
		}));
		registryResources.set(created, {
			clientId: deps.clientId,
			mcpReleases,
			unsubscribers,
			jitUnsubscribers,
			forgetPluginTools: (conversationId) => deps.pluginTools.forget(deps.clientId, conversationId),
		});
		return created;
	}

	function wrapSessionReloadOverrides(session: unknown, reapply: () => void): void {
		try {
			const target = session as {
				reload?: (this: unknown, ...args: unknown[]) => unknown;
				__keelSessionReloadWrap?: boolean;
			};
			if (!target || typeof target.reload !== "function" || target.__keelSessionReloadWrap) return;
			const original = target.reload;
			target.reload = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
				try {
					return await original.apply(this, args);
				} finally {
					try {
						reapply();
					} catch {}
				}
			};
			target.__keelSessionReloadWrap = true;
		} catch {}
	}
}
