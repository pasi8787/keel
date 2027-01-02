import { join } from "node:path";
import { CoreEngine } from "../../core/runtime/app/core-engine.js";
import type { ServerLang } from "../../i18n.js";
import type { EngineService } from "../../core/runtime/engine-service.js";
import * as compactionSidecar from "../../compaction-state.js";
import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import { createCoreModelAdmin } from "../../core-model-adapter.js";
import { TerminalManager } from "../../terminals.js";
import { createCoreTerminalBash } from "../../core-terminal-bash-adapter.js";
import { createRemoteSdkOperations, getGlobalRemoteSshService } from "../../remote-ssh-service.js";
import { createCoreSettingsAdapter } from "../../core-settings-adapter.js";
import { createCoreSlashCommands } from "../../core-commands-adapter.js";
import { createCoreAttachments } from "../../core-attachments-adapter.js";
import { createCoreFiles } from "../../core-files-adapter.js";
import { createCoreScmCommitMessage } from "../../core-scm-adapter.js";
import { createCoreBackground } from "../../core-background-adapter.js";
import { createCorePlugins } from "../../core-plugin-adapter.js";
import { createCorePluginToolSync } from "../../core-plugin-tool-sync-adapter.js";
import { createCoreWorkspace } from "../../core-workspace-adapter.js";
import { createCoreSandbox } from "../../core-sandbox-adapter.js";
import { createCoreWorktree } from "../../core-worktree-adapter.js";
import { createCoreNativeCli, asCoreNativeCliTerminals } from "../../core-native-cli-adapter.js";
import { createCoreBotChat } from "../../core-bot-adapter.js";
import { createCoreChatModePort } from "../../core-chat-mode-adapter.js";
import { createCoreGoalRunPort } from "../../core-goal-run-adapter.js";
import { createCorePresetTranscriptPort } from "../../core-preset-adapter.js";
import { createCoreToolInfoAdapter } from "../../core-tool-info-adapter.js";
import { createCoreQuickAskAdapter } from "../../core-quick-ask-adapter.js";
import {
	hasActiveSubagentRun,
	hasPendingWaitSubscription,
	hasRunningBackgroundTask,
} from "../../wait-subscription-scan.js";
import { getLiveLspDiagnostics, makeLspTool } from "../../lsp-tool.js";
import { makeEditToolDefinition } from "../../edit-tool.js";
import { makeScheduleTool } from "../../schedule-agent-tool.js";
import { makePresentFilesTool } from "../../present-files-tool.js";
import { makeSkillTool } from "../../skill-tool.js";
import { makeBrowserScriptTool } from "../../browser-script-tool.js";
import { makeBrowserDesignTool } from "../../browser-design-tool.js";
import { makeClaimFilesTool, claimBriefingText, refreshClaimsForTurn } from "../../claim-files-tool.js";
import { extractTouches } from "../../conversation-touches.js";
import { makeObsRecallTool } from "../../obs-recall-tool.js";
import { makeCompactContextTool, buildCompactionInstructions } from "../../compact-context-tool.js";
import { makeDecideTool } from "../../decision-service.js";
import { completeWithIsolatedSession } from "../../plugin-llm.js";
import { makeCanvasTool } from "../../canvas/canvas-agent-tool.js";
import { makeEnginePluginTool } from "../../engine-plugin-tool.js";
import { workspaceScopeForCwd } from "../../memory/index.js";
import { makeMemoryTool } from "../../memory/tools.js";
import { makeWorktreeTool } from "../../worktree-tool.js";
import { runWorkspaceCommand } from "../../workspace-queue.js";
import { makeSandboxTool } from "../../sandbox-tool.js";
import { makeMcpManageTool } from "../../mcp-agent-tool.js";
import { createMcpManageToolHost } from "../../mcp-manage-host.js";
import { makePhoneTool } from "../../phone-tool.js";
import { createCoreEnginePermissionMode } from "../../core-engine-extras-adapter.js";
import type { EngineId, ServerMessage } from "../../../shared/protocol.js";
import type { AcpEnginePool } from "../engine-pool/index.js";
import type { BackgroundTaskService } from "../../background-task-service.js";
import type { ClaimStore } from "../../claim-store.js";
import type { ClientStateStore } from "../../client-state.js";
import type { CoreUiBridges } from "../../core-ui-bridge-adapter.js";
import type { PendingCheckpointStorePort } from "../../core/runtime/app/manual-compaction.js";
import type { HeadlessBrowserFallback } from "../../headless-browser.js";
import type { MarkerService } from "../../marker-service.js";
import type { McpProjectRuntimeRegistry } from "../../mcp-project-runtime.js";
import type { MemoryService } from "../../memory/service.js";
import type { SandboxManager } from "../../sandbox-service.js";
import type { SchedulerStore } from "../../scheduler-tasks.js";
import type { SkillCatalogEntry } from "../../skill-tool.js";
import type { WebUIContext } from "../../webui-context.js";
import type { CoreEngineOptions } from "../../core/runtime/app/core-engine-options.js";

export interface PiEngineDeps {
	cwd: string;
	self: () => EngineService | null;
	appVersion: () => string;
	headlessBrowser: HeadlessBrowserFallback;
	backgroundTasks: BackgroundTaskService;
	sharedStateStore: ClientStateStore;
	markerServiceFor: (
		clientId: string,
		sinks: { emit: (msg: ServerMessage) => void; isDisposed: () => boolean; lang: () => ServerLang },
	) => MarkerService;
	markerServices: Map<string, MarkerService>;
	DATA_DIR: string;
	mcpProjects: McpProjectRuntimeRegistry;
	compactionSidecar: typeof compactionSidecar;
	pendingCheckpointStore: PendingCheckpointStorePort;
	piSandboxManager: SandboxManager;
	allParallelProjectPeers: (
		cwd: string,
		excludeConvId?: string,
		excludeClientId?: string,
		skipService?: EngineService | null,
	) => Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }>;
	coreUiBridges: CoreUiBridges;
	coreWebUiOf: (
		clientId: string,
		send?: (msg: ServerMessage) => void,
		context?: { activeConversationId: () => string | null },
	) => WebUIContext;
	coreWebUis: Map<string, WebUIContext>;
	scheduler: SchedulerStore;
	skillCatalogFor: (clientId: string, cwd: string) => SkillCatalogEntry[];
	claimStore: ClaimStore;
	memoryService: MemoryService;
	resolveClientEngine: (clientId: string) => EngineId;
	acpPool: AcpEnginePool;
	externalSubagents?: CoreEngineOptions["externalSubagents"];
	conversationDelivery?: CoreEngineOptions["conversationDelivery"];
	/** 审批决策审计（#722）：宿主注入的单源写者；缺省 = 不落审计。 */
	onAudit?: CoreEngineOptions["onAudit"];
}

export function createPiEngine(deps: PiEngineDeps): EngineService {
	const {
		cwd: CWD,
		self,
		appVersion,
		headlessBrowser,
		backgroundTasks,
		sharedStateStore,
		markerServiceFor,
		markerServices,
		DATA_DIR,
		mcpProjects,
		compactionSidecar,
		pendingCheckpointStore,
		piSandboxManager,
		allParallelProjectPeers,
		coreUiBridges,
		coreWebUiOf,
		coreWebUis,
		scheduler,
		skillCatalogFor,
		claimStore,
		memoryService,
		resolveClientEngine,
		acpPool,
		externalSubagents,
		conversationDelivery,
		onAudit,
	} = deps;
	return new CoreEngine(CWD, {
		...(conversationDelivery ? { conversationDelivery } : {}),
		...(onAudit ? { onAudit } : {}),
		version: appVersion(),
		externalSubagents,
		agentDir: getAgentDir(),
		headlessPageCall: (req, signal) => headlessBrowser.handle(req, signal),
		onClientAdopted: (oldId, newId) => backgroundTasks.rebindClient(oldId, newId),

		stateStore: sharedStateStore,
		modelAdmin: (sinks) =>
			createCoreModelAdmin({
				agentDir: getAgentDir(),
				...sinks,
				extraProviderIds: () =>
					(self() as { registeredProviderIds?: () => string[] } | null)?.registeredProviderIds?.() ?? [],
			}),

		terminalManager: ({ emit, cwd, lang }) => new TerminalManager(emit, cwd, lang),

		terminalBash: createCoreTerminalBash({
			getSettings: (clientId) => sharedStateStore.getSettingsSnapshot(clientId),
		}),
		remoteOpsOf: (cwd) => createRemoteSdkOperations(cwd) ?? undefined,
		settingsFrame: (sinks) =>
			createCoreSettingsAdapter({
				...sinks,
				stateStore: sharedStateStore,

				markers: markerServiceFor(sinks.clientId, {
					emit: sinks.emit,
					isDisposed: sinks.isDisposed,
					lang: () => sinks.lang.get(),
				}),
			}),

		markers: (sinks) => {
			const service = markerServiceFor(sinks.clientId, sinks);
			return {
				onTurnSettled: (conversationId, textOf) => {
					const text = textOf();
					if (!text || !text.includes("[[")) return;
					void service.handleAssistantText(conversationId, text);
				},
				actionsOf: (conversationId) => service.getActionSuggestions(conversationId) ?? null,
				dispose: () => {
					markerServices.delete(sinks.clientId);
				},
			};
		},
		slashCommands: (sinks) => createCoreSlashCommands(sinks),

		attachments: () => createCoreAttachments(),
		files: (sinks) => createCoreFiles(sinks),

		scmCommitMessage: (sinks) =>
			createCoreScmCommitMessage({ agentDir: getAgentDir(), stateStore: sharedStateStore, ...sinks }),

		background: (sinks) => createCoreBackground({ ...sinks, tasks: backgroundTasks }),
		plugins: (sinks) =>
			createCorePlugins({
				...sinks,
				agentDir: getAgentDir(),
				dataDir: DATA_DIR,

				piSdkVersion: VERSION,
				mcpProjects: () => mcpProjects,
			}),
		mcpProjects: () => mcpProjects,

		pluginToolSync: () => createCorePluginToolSync(),

		compactionMarker: {
			mark: (file, state) => {
				compactionSidecar.markSync(file, state);
			},
			finish: (file) => {
				compactionSidecar.finish(file);
			},
			consume: (file) => compactionSidecar.consumeInterrupted(file),
		},

		pendingCheckpoint: pendingCheckpointStore,
		workspaceHost: () => createCoreWorkspace({ dataDir: DATA_DIR }),
		sandbox: (sinks) => createCoreSandbox({ dataDir: DATA_DIR, manager: piSandboxManager, ...sinks }),
		worktree: () => createCoreWorktree(),

		nativeCli: (sinks) =>
			createCoreNativeCli({
				dataDir: DATA_DIR,
				terminalOf: (id, cwd) => asCoreNativeCliTerminals(sinks.terminalOf(id, cwd)),
				emit: (msg) => sinks.emit(msg),
				publish: () => sinks.publish(),
				refreshSessions: () => sinks.refreshSessions(),
				renameConversation: (id, title) => sinks.renameConversation?.(id, title),
				inheritModel: (preset) => sinks.inheritModel(preset),

				notify: (input) => sinks.notifyMobile?.(input),
				remoteService: () => getGlobalRemoteSshService(),
			}),

		bots: () => createCoreBotChat({ agentDir: getAgentDir() }),

		chatMode: (sinks) => createCoreChatModePort(sinks),

		goalRun: (sinks) => createCoreGoalRunPort({ sinks, stateStore: sharedStateStore }),

		presetTranscript: (sinks) => createCorePresetTranscriptPort(sinks),

		toolInfo: (sinks) => createCoreToolInfoAdapter(sinks),

		quickAsk: () => createCoreQuickAskAdapter(),
		externalParallelPeers: (cwd, excludeConvId, excludeClientId) =>
			allParallelProjectPeers(cwd, excludeConvId, excludeClientId, self()),

		uiBridge: (clientId, send, context) =>
			coreUiBridges.portOf(clientId, coreWebUiOf(clientId, send, context), () => {
				coreWebUis.delete(clientId);
			}),

		retainEvidence: (_clientId, conv) => ({
			hasActiveSubagentRun: hasActiveSubagentRun({ sessionId: conv.meta.sessionFile }),
			hasPendingWake: hasPendingWaitSubscription({ sessionId: conv.meta.sessionFile }),
			hasRunningBackgroundTask: hasRunningBackgroundTask({
				cwd: conv.meta.cwd,
				sessionFile: conv.meta.sessionFile,
			}),
		}),

		cancelDiscardedSchedules: async (input) => {
			await scheduler.cancelUnstartedFromCalls(input.sessionFile, input.toolCallIds, input.commit);
		},

		lsp: {
			liveDiagnostics: (absPath, cwd) => getLiveLspDiagnostics(absPath, cwd),
			tool: ({ cwd, lang }) => makeLspTool({ cwd, lang }),
		},

		hostTools: {
			editTool: ({ cwd, lang }) => makeEditToolDefinition(cwd, () => lang() as ServerLang),

			schedule: ({ cwd, conversationId, sessionFile, botId, lang }) =>
				makeScheduleTool(
					{
						store: () => scheduler,
						cwd: () => cwd,
						activeConversationId: () => conversationId,
						...(botId ? { botId: () => botId } : {}),

						engine: () => "pi",

						executionSource: () => ({ cwd, conversationId, sessionFile: sessionFile?.() ?? "" }),
					},
					conversationId,
					lang as () => ServerLang,
				),

			presentFiles: ({ cwd, lang }) => makePresentFilesTool(cwd, { getLang: lang as () => ServerLang }),

			skill: ({ cwd, clientId, lang, agentProfile }) => {
				return makeSkillTool(
					{
						listSkills: () => {
							const all = skillCatalogFor(clientId, cwd);
							const profile = agentProfile?.();
							const allowed = Array.isArray(profile?.skills) ? new Set(profile.skills) : undefined;
							return allowed ? all.filter((skill) => allowed.has(skill.name)) : all;
						},
					},
					lang as () => ServerLang,
				);
			},

			browserScript: ({ conversationId, lang }, pageCall) => makeBrowserScriptTool({ pageCall, lang }, conversationId),
			browserDesign: ({ conversationId, lang }, pageCall) => makeBrowserDesignTool({ pageCall, lang }, conversationId),

			claimFiles: ({ cwd, conversationId, title, lang }) =>
				makeClaimFilesTool(
					{ cwd: () => cwd, self: () => ({ convId: conversationId, title }), store: () => claimStore },
					lang as () => ServerLang,
				),

			claimReminder:
				({ clientId, cwd, conversationId, title }) =>
				(input) => {
					const parallelOn = sharedStateStore.getSettings(clientId)?.parallelReminderEnabled !== false;
					const peers = parallelOn ? allParallelProjectPeers(cwd, conversationId, clientId) : [];
					return claimBriefingText({
						cwd,
						self: { convId: conversationId, title },

						claims: refreshClaimsForTurn(claimStore, cwd, conversationId),
						peers,
						touches: () => extractTouches(input.messages as never),
					});
				},

			obsRecall: ({ sessionFile }) => makeObsRecallTool({ sessionsDir: join(getAgentDir(), "sessions"), sessionFile }),

			decide: ({ clientId, cwd }) =>
				makeDecideTool({
					settings: () => {
						const s = sharedStateStore.getSettings(clientId);
						return {
							decisionProvider: s?.decisionProvider,
							decisionModel: s?.decisionModel,
							decisionEndpoint: s?.decisionEndpoint,
							decisionApiKey: s?.decisionApiKey,
						};
					},
					completeLlm: (req) => completeWithIsolatedSession({ cwd, agentDir: getAgentDir() }, req),
				}),

			compactContext: ({ conversationId, lang }, sink) =>
				makeCompactContextTool(
					{
						conversationId: () => conversationId,
						getContextStats: () => sink.stats(),
						scheduleCompaction: (pending) =>
							sink.enqueue({
								instructions: buildCompactionInstructions(pending.focus, pending.summary),
								focus: pending.focus,
								...(pending.keepRecentTokens === undefined ? {} : { keepRecentTokens: pending.keepRecentTokens }),
								...(pending.summary ? { summary: pending.summary } : {}),

								resume: true,
							}),
					},
					lang as () => ServerLang,
				),

			canvas: ({ cwd, lang }) => makeCanvasTool({ dataDir: DATA_DIR, getCwd: () => cwd }, lang as () => ServerLang),

			enginePlugin: ({ lang }) => makeEnginePluginTool({ dataDir: () => DATA_DIR }, lang as () => ServerLang),

			memory: ({ cwd, conversationId, readOnly }) => {
				const wsScope = workspaceScopeForCwd(cwd);
				return makeMemoryTool(memoryService, {
					defaultScope: wsScope,
					defaultScopes: [wsScope, "global"],
					readOnly: Boolean(readOnly),
					caller: {
						kind: "agent",
						id: conversationId,
						allowedScopes: ["global", wsScope],
					},
				});
			},

			worktree: ({ clientId, lang }) => {
				const cs = self()?.get(clientId);
				if (!cs) return undefined;
				return makeWorktreeTool(
					{
						getCwd: () => cs.cwd,
						setCwd: (path) => runWorkspaceCommand(cs, () => cs.setCwd(path)),
						onWorktreeChanged: async () => {
							await cs.refreshWorktreeInfo?.();
						},
					},
					lang as () => ServerLang,
				);
			},

			sandbox: ({ clientId, conversationId, lang, askApproval }) => {
				const cs = self()?.get(clientId);
				if (!cs) return undefined;
				return makeSandboxTool(
					{
						sandboxes: piSandboxManager,
						getCwd: () => cs.cwd,
						setCwd: (path) => runWorkspaceCommand(cs, () => cs.setCwd(path)),
						onSandboxesChanged: async () => {
							await cs.pushProjects();
							cs.flushSnapshot();
						},
						...(askApproval ? { askApproval } : {}),
						getConversationId: () => conversationId,
						resetSandbox: (target) => piSandboxManager.reset(target),
						destroySandbox: (target) => piSandboxManager.destroy(target),
						applySandboxToSource: (target, revision) => piSandboxManager.applyToSource(target, revision),
					},
					lang as () => ServerLang,
				);
			},

			mcpManage: ({ clientId, cwd, lang }) => {
				const cs = self()?.get(clientId);
				if (!cs) return undefined;
				return makeMcpManageTool(
					createMcpManageToolHost({
						agentDir: getAgentDir(),
						dataDir: DATA_DIR,
						cwd,
						bridge: () => mcpProjects.peekBridge(cwd),
						prepare: () => mcpProjects.prepare(cwd),
						reload: (scope) => mcpProjects.reload(cwd, scope),
						afterChange: () => cs.reloadMcp?.(),
					}),
					lang as () => ServerLang,
				);
			},

			phone: ({ conversationId }, phoneCall) => makePhoneTool({ phoneCall }, conversationId),
		},
		enginePermissionMode: (sinks) =>
			createCoreEnginePermissionMode({
				clientId: sinks.clientId,
				engine: () => resolveClientEngine(sinks.clientId),
				session: () => acpPool.get("claude")?.get(sinks.clientId),
			}),
	});
}
