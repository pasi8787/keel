import { randomUUID } from "node:crypto";
import {
	AgentSession,
	PluginHost,
	Transcript,
	TranscriptLeaseRegistry,
	createApprovalPlugin,
	createAskUserPlugin,
	createCodemodePlugin,
	createDefaultKeelPlugins,
	createHostToolSource,
	createSubagentPlugin,
	createToolSearchPlugin,
	createDelegateModeGate,
	createPlanModeGate,
	discoverPromptContextFiles,
	discoverSkillSummaries,
	fsPromptContextSource,
	resolveProfile,
	textResult,
	type ApprovalDecision,
	type ApprovalPreDecision,
	type ToolCallContext,
	type HostToolEntry,
	type HostToolSource,
	type ModelRef,
	type ModelTransport,
	type DelegateModeGate,
	type PlanModeGate,
	type PluginDef,
	type ToolPolicy,
	type PromptContextSource,
	type ProfilePatch,
	type ThinkingLevel,
	type ToolExposure,
	type TurnEvent,
} from "../../keel-engine/src/index.js";
import type { PromptAttachment, SlashCommandInfo, UiQuestion, AgentEngineCapabilities } from "../../shared/protocol.js";
import { isInsideRoots } from "../path-boundary.js";
import type { InternalMcpToolDef } from "../universal/internal-mcp.js";
import { ApprovalBridge } from "./keel-approval-bridge.js";
import { CANCELLED, fromQuestionResult, toUiQuestions } from "./ask-user-bridge.js";
import { SubagentSinkBridge } from "./subagent-sink-bridge.js";
import type { HostDelegatePolicy } from "../delegate-bridge.js";
import type { HostReadOnlyTrust } from "../readonly-bridge.js";
import { deriveKeelCapabilities } from "./keel-capabilities.js";
import { startKeelEngine } from "./keel-engine.js";
import { createTranscript, forkTranscript, resumeTranscript, transcriptPathOf } from "./keel-transcript.js";
import type { RemoteSshTransport } from "./keel-ssh-backend.js";
import { collectHostToolEntries } from "./keel-host-tools.js";
import { buildKeelPlan, type KeelPlan } from "./keel-plan.js";
import { runKeelTurn, steerKeelSession } from "./keel-turn.js";
import { materializeAttachmentHashes } from "../attachment-hash-materialize.js";
import { buildToolPolicy, createKeelSession, resolveDisabledTools } from "./keel-session.js";
import { buildKeelProfile } from "./keel-profile.js";
import { buildKeelPrompt, collectPromptToolSnapshot, type KeelPromptState } from "./keel-prompt.js";
import { BUILTIN_TOOL_SUMMARY } from "../core/contracts/tool-descriptions.js";
import type { HostPlanModePolicy } from "../plan-mode-bridge.js";
import {
	BaseAgentDriver,
	type AgentCapabilities,
	type AgentEventSink,
	type AgentSubagentSink,
	type DriverModelInfo,
	type SteerOutcome,
} from "../universal/driver-base.js";

const sharedLeases = new TranscriptLeaseRegistry();

export type { KeelExternalTool } from "./keel-external-tool.js";
import type { KeelExternalTool } from "./keel-external-tool.js";

export interface KeelRuntimeSettings {
	readonly disabledAgentTools?: readonly string[];
	readonly disabledPluginTools?: readonly string[];
	readonly disabledSkills?: readonly string[];
	readonly toolLazyLoading?: boolean;
	readonly toolOnDemandTools?: readonly string[];
	readonly codemodeMode?: "on" | "only";
	readonly softCapTokens?: number;
	readonly autoCompactionInstructions?: string;

	readonly retryMaxAttempts?: number;
	readonly promptMode?: "replace" | "append";
	readonly customSystemPrompt?: string;
	readonly promptTemplate?: string;
	readonly promptOverrides?: Record<string, string>;
	readonly promptDisabled?: readonly string[];
	readonly planModePromptMode?: "append" | "replace";
	readonly planModePrompt?: string;
	readonly toolApprovalEnabled?: boolean;
	/** 用户自存的额外审批安全根（宿主设置已规范化；只进审批规则求值，不扩任何工具层边界）。 */
	readonly allowRoots?: readonly string[];
	/** 用户显式允许只读放行的工具名（只喂动作级只读判定，不碰工具层边界）。 */
	readonly trustedReadOnlyTools?: readonly string[];
	/** 用户显式信任其 `readOnlyHint` 的插件/MCP ID。 */
	readonly trustedReadOnlyPlugins?: readonly string[];
}

export interface KeelDriverOptions {
	readonly dataDir?: string;
	readonly agentDir?: string;

	readonly transport?: ModelTransport;

	readonly remote?: { readonly uri: string; readonly root: string; readonly transport: RemoteSshTransport };

	readonly sandbox?: { readonly root: string };

	readonly getExternalTools?: (cwd: string) => readonly KeelExternalTool[];

	readonly contextSource?: PromptContextSource;

	readonly planModePolicy?: HostPlanModePolicy;

	readonly delegateModePolicy?: HostDelegatePolicy;

	readonly approvalDecider?: (call: ToolCallContext) => ApprovalPreDecision;
	/**
	 * 审批规则库工厂（与上者二选一，优先）：宿主提供建评测器的窄口，驱动用**本对话**的
	 * cwd 与根（隐式 /tmp + 用户 allowRoots）现场构建。现成 `approvalDecider` 只能拿到
	 * 服务级快照，cwd 对不上按对话切换后的工作区。
	 */
	readonly createApprovalDecider?: (env: {
		readonly cwd: () => string;
		readonly approvalExtraRoots: () => readonly string[];
	}) => (call: ToolCallContext) => ApprovalPreDecision;
	/** 动作级只读判定（宿主单源，如 `worktree list`）：命中就跳过审批弹窗；第三参由驱动从设置快照注入信任名单。 */
	readonly readOnlyCall?: (
		toolName: string,
		args: Record<string, unknown>,
		trust?: HostReadOnlyTrust,
		toolDef?: unknown,
	) => boolean;
	/** 宿主侧实时设置快照（工具管理 / 上下文软上限 / 系统提示词 / 审批开关）。 */
	readonly getSettings?: () => KeelRuntimeSettings | undefined;

	readonly getDisabledTools?: () => readonly string[];
}

function parseModelId(raw: string): ModelRef | null {
	const trimmed = raw.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash >= trimmed.length - 1) return null;
	return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

export class KeelAgentDriver extends BaseAgentDriver {
	readonly id = "keel";
	readonly name = "Keel";

	readonly supportsApprovalEdit = true;

	get capabilities(): AgentCapabilities {
		const caps = this.getEngineCapabilities();
		return {
			supportsTreeFork: caps.treeFork,
			supportsHistoryEdit: caps.messageEdit,
			supportsToolPromptOverride: caps.toolPromptOverride,
			supportsModelSwitch: true,
			supportsThinkingLevels: true,
			supportsAskUser: true,
			nativeAskUser: true,
			supportsSubagents: caps.subagents,
			supportsSteering: caps.steer,
			mcpTransport: "none",

			inProcessTools: true,
		};
	}

	override getEngineCapabilities(): AgentEngineCapabilities {
		const gates = [
			...(this.options.planModePolicy ? (["plan"] as const) : []),
			...(this.options.delegateModePolicy ? (["delegate"] as const) : []),
		];
		const backends = this.options.remote
			? (["local", "ssh"] as const)
			: this.options.sandbox
				? (["local", "sandbox"] as const)
				: (["local"] as const);
		const host = this.host;
		if (!host) return deriveKeelCapabilities({ gates, backends, tools: [], services: this.resolvePlannedServices() });
		return deriveKeelCapabilities({
			gates,
			backends,
			tools: host
				.get("tools")
				.listAll()
				.map((tool) => tool.name),
			services: [...host.dump().services],
		});
	}

	private readonly options: KeelDriverOptions;
	private readonly approvals = new ApprovalBridge({
		sink: () => this.activeSink,
		enabled: () => this.readSettings().toolApprovalEnabled !== false,
	});
	private readonly subagents = new SubagentSinkBridge({ sink: () => this.activeSink, cwd: () => this.cwd });
	private activeSink: AgentEventSink | null = null;
	private host: PluginHost | null = null;
	private session: AgentSession | null = null;
	private modelRef: ModelRef | null = null;
	private thinkingLevel: ThinkingLevel | undefined;
	private systemAppendix = "";
	private appendixCleanup: (() => void) | null = null;
	private liveSettingsOverride: KeelRuntimeSettings | null = null;

	private internalHostTools: readonly InternalMcpToolDef[] = [];
	private hostToolSource: HostToolSource | null = null;
	private planGate: PlanModeGate | null = null;
	private planMode = false;
	private delegateGate: DelegateModeGate | null = null;
	private delegateMode = false;
	private profilePlan: KeelPlan | null = null;
	private plannedServices: readonly string[] | null = null;

	constructor(cwd: string, options: KeelDriverOptions = {}) {
		super(cwd);
		this.options = options;
	}

	override setCwd(cwd: string): void {
		if (cwd === this.cwd) return;
		super.setCwd(cwd);

		const prevHost = this.host;
		this.host = null;
		this.hostToolSource = null;

		this.profilePlan = null;
		this.plannedServices = null;
		this.appendixCleanup?.();
		this.appendixCleanup = null;
		if (prevHost) {
			void prevHost.dispose().catch(() => {});
		}
	}

	override setInternalTools(tools: readonly InternalMcpToolDef[] | null): void {
		this.internalHostTools = tools ?? [];
		// host 尚未启动时是空操作：启动时 ToolSource 会按 `collectHostTools()` 重读一次。
		if (!this.hostToolSource) return;
		const entries = this.collectHostTools();
		this.profilePlan?.noteToolEntries(entries);
		this.hostToolSource.sync(entries);
	}

	override setPlanMode(enabled: boolean): void {
		this.planMode = enabled;
		this.planGate?.setEnabled(enabled);
	}

	override setDelegateMode(enabled: boolean): void {
		this.delegateMode = enabled;
		this.delegateGate?.setEnabled(enabled);
	}

	private collectHostTools(): HostToolEntry[] {
		return collectHostToolEntries({
			external: this.options.getExternalTools?.(this.cwd) ?? [],
			internal: this.internalHostTools,
		});
	}

	override applySettingsSnapshot(settings: Record<string, unknown>): void {
		this.liveSettingsOverride = settings as KeelRuntimeSettings;
		if (this.session) {
			this.syncSessionPolicy(this.session);
		}
	}

	override async getSkills(): Promise<Array<{ name: string; description: string; filePath?: string }>> {
		return this.contextSource()
			.skills({ cwd: this.cwd, agentDir: this.options.agentDir })
			.map((s) => ({ ...s }));
	}

	private contextSource(): PromptContextSource {
		return this.options.contextSource ?? fsPromptContextSource;
	}

	private readSettings(): KeelRuntimeSettings {
		return this.liveSettingsOverride ?? this.options.getSettings?.() ?? {};
	}

	/** 只读信任名单：与 `allowRoots` 同源同快照（现读现用，保存设置即生效，不需要重启）。 */
	private readOnlyTrust(): HostReadOnlyTrust {
		const s = this.readSettings();
		return {
			trustedReadOnlyTools: s.trustedReadOnlyTools?.length ? new Set(s.trustedReadOnlyTools) : undefined,
			trustedReadOnlyPlugins: s.trustedReadOnlyPlugins?.length ? new Set(s.trustedReadOnlyPlugins) : undefined,
		};
	}

	/** 审批规则评测器：工厂优先（按对话 cwd/根），否则退回现成函数。 */
	private resolveApprovalDecider(): ((call: ToolCallContext) => ApprovalPreDecision) | undefined {
		const factory = this.options.createApprovalDecider;
		if (factory) {
			return factory({
				cwd: () => this.cwd,
				// 设置快照由宿主按客户端推送（`applySettingsSnapshot`），`allowRoots` 入库前已规范化。
				approvalExtraRoots: () => this.readSettings().allowRoots ?? [],
			});
		}
		return this.options.approvalDecider;
	}

	private resolvePlannedServices(): readonly string[] {
		if (!this.plannedServices) {
			const { base, patches } = this.buildProfilePlan();
			const enabled = resolveProfile(base, patches).rows.filter((row) => row.enabled);
			this.plannedServices = [...new Set(enabled.flatMap((row) => row.provides))];
		}
		return this.plannedServices;
	}

	private buildProfilePlan(): KeelPlan {
		if (this.profilePlan) return this.profilePlan;
		this.profilePlan = buildKeelPlan({
			cwd: this.cwd,
			...(this.options.agentDir ? { agentDir: this.options.agentDir } : {}),
			...(this.options.dataDir ? { dataDir: this.options.dataDir } : {}),
			...(this.options.remote ? { remote: this.options.remote } : {}),
			...(this.options.sandbox ? { sandboxRoot: this.options.sandbox.root } : {}),
			...(this.options.transport ? { transport: this.options.transport } : {}),
			hostTools: () => this.internalHostTools,
			...(this.options.getExternalTools ? { externalTools: this.options.getExternalTools } : {}),
			...(this.options.planModePolicy
				? {
						planModePolicy: this.options.planModePolicy,
						// 与审批门禁的 `readOnlyCall` 同源：计划模式的只读信任也现读设置快照。
						planModeTrust: () => this.readOnlyTrust(),
					}
				: {}),
			...(this.options.delegateModePolicy ? { delegateModePolicy: this.options.delegateModePolicy } : {}),
			...(this.resolveApprovalDecider() ? { approvalDecider: this.resolveApprovalDecider()! } : {}),
			...(this.options.readOnlyCall
				? {
						// 信任名单现读现注入：`profilePlan` 只建一次，设置保存后也要跟着生效。
						// 第四参（宿主侧工具声明）原样转发：插件 ID 信任要读声明上的 `readOnlyHint` / `pluginId`。
						readOnlyCall: (name, args, _trust, toolDef) =>
							this.options.readOnlyCall!(name, args, this.readOnlyTrust(), toolDef),
					}
				: {}),
			approvals: this.approvals,
			subagents: this.subagents,
			retrySettings: () => ({ maxRetries: this.readSettings().retryMaxAttempts }),
			leases: sharedLeases,
			session: () => this.session,
			host: () => this.host,
			model: () => this.modelRef,
			sink: () => this.activeSink,
		});
		return this.profilePlan;
	}

	private async ensureHost(): Promise<PluginHost> {
		if (this.host) return this.host;
		const plan = this.buildProfilePlan();
		const { host } = await startKeelEngine(plan, {
			planMode: this.planMode,
			delegateMode: this.delegateMode,
			...(this.options.transport ? { transport: this.options.transport } : {}),
			slots: {
				soul: () => (this.planPromptReplacesSoul() ? "" : this.buildPromptState().effectiveSystemPrompt),
				planMode: () => {
					if (!this.planMode || !this.options.planModePolicy) return "";
					const s = this.readSettings();
					return this.options.planModePolicy.prompt(
						s.planModePromptMode === "replace" ? "replace" : "append",
						s.planModePrompt ?? "",
					);
				},
				delegateMode: () => {
					if (!this.delegateMode || !this.options.delegateModePolicy) return "";
					return this.options.delegateModePolicy.prompt();
				},
			},
		});
		this.host = host;
		this.hostToolSource = plan.hostToolSource;
		this.planGate = plan.planGate;
		this.delegateGate = plan.delegateGate;
		this.syncAppendixSlot();
		return host;
	}

	private planPromptReplacesSoul(): boolean {
		const s = this.readSettings();
		return this.planMode && s.planModePromptMode === "replace" && Boolean(s.planModePrompt?.trim());
	}

	private promptToolPolicy(s: KeelRuntimeSettings): ToolPolicy {
		const disabled = this.disabledToolNames(s);
		const onDemand = s.toolLazyLoading ? [...(s.toolOnDemandTools ?? [])] : [];
		return {
			...(disabled.length > 0 ? { disabled } : {}),
			...(onDemand.length > 0 ? { onDemand } : {}),
			...(s.codemodeMode === "only" ? { codemodeOnly: true } : {}),
		};
	}

	private buildPromptState(): KeelPromptState {
		const s = this.readSettings();
		const policy = this.promptToolPolicy(s);
		const snapshot = collectPromptToolSnapshot({
			...(this.host ? { registry: this.host.get("tools") } : {}),
			policy,
			fallback: BUILTIN_TOOL_SUMMARY,
		});
		const disabledSkills = new Set(s.disabledSkills ?? []);
		const skills = this.contextSource()
			.skills({ cwd: this.cwd, agentDir: this.options.agentDir })
			.filter((skill) => !disabledSkills.has(skill.name));
		return buildKeelPrompt({
			settings: s,
			cwd: this.cwd,
			disabledTools: policy.disabled ?? [],
			tools: snapshot,
			context: this.contextSource().discover({ cwd: this.cwd, agentDir: this.options.agentDir }),
			skills,
		});
	}

	override getPromptPreview(): {
		promptSourceDefaults: Record<string, string>;
		effectiveSystemPrompt: string;
		toolsSchema: string;
	} {
		return this.buildPromptState();
	}

	private syncAppendixSlot(): void {
		this.appendixCleanup?.();
		this.appendixCleanup = null;
		if (!this.host || !this.systemAppendix.trim()) return;
		const composer = this.host.get("promptComposer");
		const text = this.systemAppendix;
		const dispose = composer.addSlot({
			id: "host-appendix",
			priority: 50,
			render: () => text,
		});
		this.appendixCleanup = () => {
			void dispose();
		};
	}

	private transcriptFileOf(sessionId: string): string | null {
		return transcriptPathOf(this.options.dataDir, sessionId);
	}

	private async resolveActiveModel(host: PluginHost): Promise<ModelRef> {
		if (this.modelRef) return this.modelRef;
		const models = await host.get("transport").listModels();
		if (models.length === 0) {
			throw new Error("Keel engine has no configured models. Please configure an API key first.");
		}
		const first = models[0]!;
		this.modelRef = { provider: first.provider, id: first.id };
		return this.modelRef;
	}

	private disabledToolNames(s: KeelRuntimeSettings): string[] {
		return resolveDisabledTools({
			settings: s,
			hostToolNames: this.internalHostTools.map((tool) => tool.name),
			extraDisabled: this.options.getDisabledTools?.() ?? [],
		});
	}

	private syncSessionPolicy(session: AgentSession): void {
		const s = this.readSettings();
		session.setPolicy(buildToolPolicy({ settings: s, disabled: this.disabledToolNames(s) }));
	}

	private createSessionInstance(host: PluginHost, sessionId: string, transcript: Transcript): AgentSession {
		const settings = this.readSettings();
		return createKeelSession({
			id: sessionId,
			cwd: this.cwd,
			host,
			model: this.modelRef,
			thinkingLevel: this.thinkingLevel,
			transcript,
			policy: buildToolPolicy({ settings, disabled: this.disabledToolNames(settings) }),
			getContextSettings: () => ({
				softCapTokens: this.readSettings().softCapTokens,
				autoCompactionInstructions: this.readSettings().autoCompactionInstructions,
			}),

			getRetrySettings: () => ({ maxRetries: this.readSettings().retryMaxAttempts }),
		});
	}

	override async listModels(): Promise<DriverModelInfo[]> {
		const host = await this.ensureHost();
		const models = await host.get("transport").listModels();
		return models.map((m) => ({
			id: `${m.provider}/${m.id}`,
			name: m.name,
			provider: m.provider,
			reasoning: m.reasoning,
			contextWindow: m.contextWindow,
			contextWindowSource: "discovered",
			discoverySource: "discovered",
		}));
	}

	override async setModel(modelId: string): Promise<void> {
		const parsed = parseModelId(modelId);
		if (!parsed) return;
		this.modelRef = parsed;
		this.session?.setModel(parsed);
	}

	override setThinkingLevel(level: string): void {
		const valid: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
		const next = valid.includes(level as ThinkingLevel) ? (level as ThinkingLevel) : undefined;
		this.thinkingLevel = next;
		this.session?.setThinkingLevel(next);
	}

	override setSystemPromptAppendix(appendix: string): void {
		this.systemAppendix = appendix;
		this.syncAppendixSlot();
	}

	override async respondApproval(
		requestId: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
	): Promise<boolean> {
		return this.approvals.respond(requestId, decision, editedParams, reason);
	}

	override async createSession(): Promise<string> {
		const host = await this.ensureHost();
		await this.session?.dispose();
		const sessionId = randomUUID();
		const transcript = await createTranscript({
			dataDir: this.options.dataDir,
			sessionId,
			cwd: this.cwd,
			leases: sharedLeases,
		});
		this.session = this.createSessionInstance(host, sessionId, transcript);
		return sessionId;
	}

	override async resumeSession(sessionId: string): Promise<void> {
		const host = await this.ensureHost();
		if (this.session?.id === sessionId) return;
		await this.session?.dispose();
		const transcript = await resumeTranscript({
			dataDir: this.options.dataDir,
			sessionId,
			cwd: this.cwd,
			leases: sharedLeases,
		});
		this.session = this.createSessionInstance(host, sessionId, transcript);
	}

	override async forkSession(sessionId: string, atEntryId?: number): Promise<string> {
		const own = this.session?.id === sessionId ? (this.session.transcriptStore ?? null) : null;

		const file = this.transcriptFileOf(sessionId);
		const source = own ?? (file ? await Transcript.open(file) : null);
		if (!source) return "";
		return forkTranscript({
			source,
			borrowed: Boolean(own),
			newSessionId: randomUUID(),
			dataDir: this.options.dataDir,
			atEntryId,
		});
	}

	override async getSlashCommands(): Promise<SlashCommandInfo[]> {
		return [
			{ name: "compact", description: "Compact conversation history into a summary", source: "extension" },
			{ name: "keel-plugins", description: "Inspect active Keel engine plugin tree", source: "extension" },
		];
	}

	override async execSlashCommand(
		name: string,
		_args: string,
		context?: {
			emitNotice?: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
			sink?: AgentEventSink;
		},
	): Promise<boolean> {
		if (name === "compact") {
			if (!this.session) {
				context?.emitNotice?.("warning", "当前没有活跃会话可压缩", "No active session to compact");
				return true;
			}
			const host = await this.ensureHost();
			const model = await this.resolveActiveModel(host);
			this.session.setModel(model);
			const summary = await this.session.compactNow();
			context?.emitNotice?.(
				"info",
				`上下文已压缩（摘要 ${summary.length} 字）`,
				`Context compacted (${summary.length} chars summary)`,
			);
			return true;
		}
		if (name === "keel-plugins") {
			const host = await this.ensureHost();
			const dump = host.dump();
			const lines = dump.plugins.map(
				(p) => `${p.enabled ? "✓" : "✗"} ${p.id} (${p.replacedBy ? `replaced by ${p.replacedBy}` : p.source})`,
			);
			const text = `Keel Engine Plugins:\n${lines.join("\n")}`;
			context?.sink?.onTextDelta(text);
			context?.sink?.onTurnComplete();
			return true;
		}
		return false;
	}

	override async sendPrompt(
		prompt: string,
		attachments: PromptAttachment[] | undefined,
		sink: AgentEventSink,
	): Promise<void> {
		const host = await this.ensureHost();
		if (!this.session) {
			const sid = await this.createSession();
			sink.onSessionStarted?.(sid);
		}
		const session = this.session!;
		const resolvedAttachments = await materializeAttachmentHashes(attachments, {
			clientId: "keel",
			dataDir: this.options.dataDir,
		});
		const model = await this.resolveActiveModel(host);
		session.setModel(model);
		this.syncSessionPolicy(session);
		await runKeelTurn({
			session,
			sink,
			model,
			prompt,
			...(resolvedAttachments.length ? { attachments: resolvedAttachments } : {}),
			setActiveSink: (next) => {
				this.activeSink = next;
			},
		});
	}

	override async steer(prompt: string, attachments?: PromptAttachment[]): Promise<SteerOutcome> {
		return steerKeelSession(this.session, prompt, attachments);
	}

	override async abort(): Promise<void> {
		this.approvals.cancelAll("Aborted");
		this.session?.abort();
	}

	override async dispose(): Promise<void> {
		this.approvals.cancelAll("Driver disposed");
		this.subagents.clear();
		this.activeSink = null;
		this.appendixCleanup?.();
		this.appendixCleanup = null;
		await this.session?.dispose();
		this.session = null;
		await this.host?.dispose();
		this.host = null;
	}
}
