import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import type { EngineId, ServerMessage } from "../../../shared/protocol.js";
import { createApprovalRuleDecider } from "../../approval-rule-decider.js";
import { hostReadOnlyCall } from "../../readonly-bridge.js";
import { claimBriefingText, makeClaimFilesTool, refreshClaimsForTurn } from "../../claim-files-tool.js";
import * as compactionSidecar from "../../compaction-state.js";
import { buildCompactionInstructions, makeCompactContextTool } from "../../compact-context-tool.js";
import { asCoreNativeCliTerminals, createCoreNativeCli } from "../../core-native-cli-adapter.js";
import { resolvePiEngineAttach } from "../../core/runtime/app/engine-mode.js";
import { DurableAgentService } from "../../durable/index.js";
import type { EngineService } from "../../engine-service.js";
import { KeelAgentService } from "../../keel-engine/index.js";
import { getLiveLspDiagnostics, makeLspTool } from "../../lsp-tool.js";
import { MarkerService } from "../../marker-service.js";
import { parseRemoteWorkspaceUri, type RemoteSshService } from "../../remote-ssh-service.js";
import type { ServerLang } from "../../i18n.js";
import { createPiEngine } from "../pi-engine/index.js";
import { createExternalSubagentsBridge, EXTERNAL_SUBAGENT_ENGINES } from "./external-subagents-bridge.js";
import { UniversalAgentService } from "../../universal/universal-service.js";
import {
	AgyAcpDriver,
	ClaudeAcpDriver,
	CodexAcpDriver,
	DshAcpDriver,
	OpenCodeAcpDriver,
	PiAcpDriver,
} from "../../universal/index.js";
import type { AcpEnginePool } from "../engine-pool/index.js";
import type { BackgroundTaskService } from "../../background-task-service.js";
import type { ClaimStore } from "../../claim-store.js";
import type { ClientStateStore } from "../../client-state.js";
import type { ApprovalRulesStore } from "../../core/runtime/approval-rules.js";
import type { CoreUiBridges } from "../../core-ui-bridge-adapter.js";
import type { CoreEngineOptions } from "../../core/runtime/app/core-engine-options.js";
import type { HeadlessBrowserFallback } from "../../headless-browser.js";
import type { McpProjectRuntimeRegistry } from "../../mcp-project-runtime.js";
import type { MemoryService } from "../../memory/service.js";
import type { PendingCheckpointStorePort } from "../../core/runtime/app/manual-compaction.js";
import type { SandboxManager } from "../../sandbox-service.js";
import type { SchedulerStore } from "../../scheduler-tasks.js";
import type { SkillCatalogEntry } from "../../skill-tool.js";
import type { WebUIContext } from "../../webui-context.js";

export interface EngineRegistryDeps {
	acpPool: AcpEnginePool;
	cwd: string;
	dataDir: string;
	sharedStateStore: ClientStateStore;
	backgroundTasks: BackgroundTaskService;
	getInternalMcpUrl: () => string | null;
	sharedApprovalRules: ApprovalRulesStore;
	piSandboxManager: SandboxManager;
	getPiServiceInstance: () => EngineService | null;
	setPiServiceInstance: (next: EngineService | null) => void;
	getHeadlessBrowser: () => HeadlessBrowserFallback;
	getMcpProjects: () => McpProjectRuntimeRegistry;
	pendingCheckpointStore: PendingCheckpointStorePort;
	getScheduler: () => SchedulerStore;
	getClaimStore: () => ClaimStore;
	memoryService: MemoryService;
	getSharedSocketCount: () => number;
	isSharedQuiesced: () => boolean;
	getWireEngineHooks: () => ((svc: EngineService) => void) | null;
	allParallelProjectPeers: (
		cwd: string,
		excludeConvId?: string,
		excludeClientId?: string,
		skipService?: EngineService | null,
	) => Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }>;
	coreUiBridges: CoreUiBridges;
	coreWebUis: Map<string, WebUIContext>;
	coreWebUiOf: (
		clientId: string,
		send?: (msg: ServerMessage) => void,
		context?: { activeConversationId: () => string | null },
	) => WebUIContext;
	skillCatalogFor: (clientId: string, cwd: string) => SkillCatalogEntry[];
	resolveClientEngine: (clientId: string) => EngineId;
	getGlobalRemoteSshService: () => RemoteSshService | null;
	appVersion: () => string;
	getConversationDelivery?: () => CoreEngineOptions["conversationDelivery"];
	/** 审批决策审计（#722）：宿主注入的单源写者，内置/宿主两条闸路共用；缺省 = 不落审计。 */
	onAudit?: CoreEngineOptions["onAudit"];
}

export function createEngineRegistry(deps: EngineRegistryDeps): {
	ensureEngine: (engine: EngineId) => EngineService;
} {
	const {
		acpPool,
		cwd: workspaceCwd,
		dataDir,
		sharedStateStore,
		backgroundTasks,
		getInternalMcpUrl,
		sharedApprovalRules,
		piSandboxManager,
		getPiServiceInstance,
		setPiServiceInstance,
		getHeadlessBrowser,
		getMcpProjects,
		pendingCheckpointStore,
		getScheduler,
		getClaimStore,
		memoryService,
		getSharedSocketCount,
		isSharedQuiesced,
		getWireEngineHooks,
		allParallelProjectPeers,
		coreUiBridges,
		coreWebUis,
		coreWebUiOf,
		skillCatalogFor,
		resolveClientEngine,
		getGlobalRemoteSshService,
		appVersion,
		getConversationDelivery,
		onAudit,
	} = deps;

	const externalSubagents = createExternalSubagentsBridge({
		ensureEngine,
		getUniversalInstances: () =>
			acpPool
				.entries()
				.filter(
					([id, svc]) =>
						(EXTERNAL_SUBAGENT_ENGINES as readonly string[]).includes(id) && svc instanceof UniversalAgentService,
				) as Array<[string, UniversalAgentService]>,
	});

	function ensureEngine(engine: EngineId): EngineService {
		if (engine === "pi-acp") {
			return acpPool.ensureUniversal("pi-acp", (cwd) => new PiAcpDriver(cwd, { agentDir: getAgentDir(), dataDir }));
		}
		if (engine === "dsh") {
			return acpPool.ensureUniversal("dsh", (cwd) => new DshAcpDriver(cwd, { agentDir: getAgentDir(), dataDir }));
		}
		if (engine === "opencode") {
			return acpPool.ensureUniversal(
				"opencode",
				(cwd) => new OpenCodeAcpDriver(cwd, { agentDir: getAgentDir(), dataDir }),
			);
		}
		if (engine === "agy") {
			return acpPool.ensureUniversal("agy", (cwd) => new AgyAcpDriver(cwd, { agentDir: getAgentDir(), dataDir }));
		}
		if (engine === "codex") {
			return acpPool.ensureUniversal("codex", (cwd) => new CodexAcpDriver(cwd, { agentDir: getAgentDir(), dataDir }));
		}
		if (engine === "durable") {
			return acpPool.ensure(
				"durable",
				() =>
					new DurableAgentService({
						cwd: workspaceCwd,
						dataDir,
						agentDir: getAgentDir(),
						stateStore: sharedStateStore,
						backgroundTasks,
						internalMcpUrl: getInternalMcpUrl,
					}),
			);
		}
		if (engine === "keel") {
			return acpPool.ensure(
				"keel",
				() =>
					new KeelAgentService({
						// 审批规则库：与设置页共用同一个 store（同一份规则，两处不会各读各的）。
						// 服务级只给规则表来源；评测器由驱动按「本对话 cwd + 隐式 /tmp 根 + 用户 allowRoots」
						// 现场构建（cwd 随对话切换、allowRoots 随设置推送，服务级快照都对不上）。
						createApprovalDecider: (env) => {
							const decide = createApprovalRuleDecider({
								rules: () => sharedApprovalRules.list(),
								cwd: env.cwd,
								approvalExtraRoots: env.approvalExtraRoots,
							});

							return (call) =>
								decide({ toolName: call.tool.name, args: call.args, capabilities: call.tool.capabilities });
						},
						// 动作级只读单源（如 `worktree list`）：命中就不弹审批窗。
						readOnlyCall: hostReadOnlyCall,
						cwd: workspaceCwd,
						dataDir,
						agentDir: getAgentDir(),
						stateStore: sharedStateStore,
						backgroundTasks,
						internalMcpUrl: getInternalMcpUrl,

						remoteFor: (cwd) => {
							const parsed = parseRemoteWorkspaceUri(cwd);
							const svc = getGlobalRemoteSshService();
							if (!parsed || !svc) return null;
							return { uri: cwd.trim(), root: parsed.remotePath, transport: svc };
						},

						sandboxRootFor: (cwd) => piSandboxManager.getByCwd(cwd)?.path ?? null,
					}),
			);
		}
		if (engine === "claude") {
			return acpPool.ensureUniversal("claude", (cwd) => new ClaudeAcpDriver(cwd, { agentDir: getAgentDir(), dataDir }));
		}

		const markerServices = new Map<string, MarkerService>();
		const markerServiceFor = (
			clientId: string,
			sinks: { emit: (msg: ServerMessage) => void; isDisposed: () => boolean; lang: () => ServerLang },
		): MarkerService => {
			const existing = markerServices.get(clientId);
			if (existing) return existing;
			const service = new MarkerService({
				clientId,
				stateStore: sharedStateStore,
				emit: sinks.emit,
				isDisposed: sinks.isDisposed,
				getActiveConversationId: () => getPiServiceInstance()?.get(clientId)?.activeConversationId?.() ?? "",

				getSessionManager: () => undefined,
				renameConversation: (conversationId, title) => {
					const engine = getPiServiceInstance()?.get(clientId);
					if (!engine) return;
					void engine.renameConversation(conversationId, title);
					engine.flushSnapshot();
				},
				refreshMarkers: () => getPiServiceInstance()?.get(clientId)?.flushSnapshot(),

				onActionsChange: () => getPiServiceInstance()?.get(clientId)?.flushSnapshot(),
				lang: sinks.lang,

				capabilities: () => ({ actions: true }),
			});
			markerServices.set(clientId, service);
			return service;
		};

		let piServiceInstance = getPiServiceInstance();
		if (!piServiceInstance) {
			console.log(`[engine] pi → keel (server/core/runtime)${resolvePiEngineAttach() ? "" : " · attach off"}`);
			if (!piServiceInstance) {
				piServiceInstance = createPiEngine({
					cwd: workspaceCwd,
					self: () => getPiServiceInstance(),
					appVersion,
					headlessBrowser: getHeadlessBrowser(),
					backgroundTasks,
					sharedStateStore,
					markerServiceFor,
					markerServices,
					DATA_DIR: dataDir,
					mcpProjects: getMcpProjects(),
					compactionSidecar,
					pendingCheckpointStore,
					piSandboxManager,
					allParallelProjectPeers,
					coreUiBridges,
					coreWebUiOf,
					coreWebUis,
					scheduler: getScheduler(),
					skillCatalogFor,
					claimStore: getClaimStore(),
					memoryService,
					resolveClientEngine,
					acpPool,
					externalSubagents,
					...(getConversationDelivery?.() ? { conversationDelivery: getConversationDelivery() } : {}),
					...(onAudit ? { onAudit } : {}),
				});
				setPiServiceInstance(piServiceInstance);
			}
			for (let i = 0; i < getSharedSocketCount(); i++) piServiceInstance.noteSocketOpen();
			if (isSharedQuiesced()) piServiceInstance.quiesce();
			getWireEngineHooks()?.(piServiceInstance);
		}
		return piServiceInstance;
	}

	return { ensureEngine };
}
