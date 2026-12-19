/**
 * 引擎装配计划：把"宿主具备什么"折成 `{ base 插件, patches, 工具源, 两道门 }`。
 *
 * 为什么独立：这份计划是**纯构造、无副作用**的，且有两个消费者——真正的 host 启动，以及
 * "host 还没起时"的能力面（`resolvePlannedServices`）。以前两处共用驱动里的同一个私有方法，
 * 于是装配细节（钩子顺序、门禁拓扑）与驱动的其余状态纠缠在一起，翻一处要读全类。
 *
 * 边界：只装配，不启动、不 dispose；所有宿主侧状态都通过 `ctx` 里的取数函数**按需**读取
 * （会话、host、模型、sink 都可能在计划创建之后才出现）。
 */
import {
	createDelegateModeGate,
	createHostToolSource,
	createPlanModeGate,
	type DelegateModeGate,
	type HostToolEntry,
	type HostToolSource,
	type PlanModeGate,
	type PluginDef,
	type ProfilePatch,
} from "../../keel-engine/src/index.js";
import { implicitApprovalRoots, isInsideRoots } from "../path-boundary.js";
import type { HostDelegatePolicy } from "../delegate-bridge.js";
import type { HostPlanModePolicy } from "../plan-mode-bridge.js";
import type { HostReadOnlyTrust } from "../readonly-bridge.js";
import { CANCELLED, fromQuestionResult, toUiQuestions } from "./ask-user-bridge.js";
import type { ApprovalBridge } from "./keel-approval-bridge.js";
import { buildKeelProfile } from "./keel-profile.js";
import { collectHostToolEntries } from "./keel-host-tools.js";
import type { RemoteSshTarget } from "./keel-ssh-backend.js";
import { createRemoteBackendPlugin, type RemoteSshTransport } from "./keel-ssh-backend.js";
import { createSandboxBackendPlugin } from "./keel-sandbox-backend.js";
import { createTranscript } from "./keel-transcript.js";
import type { SubagentSinkBridge } from "./subagent-sink-bridge.js";
import type { KeelExternalTool } from "./keel-external-tool.js";
import type { InternalMcpToolDef } from "../universal/internal-mcp.js";
import type {
	AgentSession,
	ModelRef,
	ModelTransport,
	PluginHost,
	ToolCallContext,
	TranscriptLeaseRegistry,
} from "../../keel-engine/src/index.js";
import type { AgentEventSink } from "../universal/driver-base.js";
import type { ApprovalPreDecision } from "../../keel-engine/src/plugins/approval.js";

export interface KeelPlanContext {
	readonly cwd: string;
	readonly agentDir?: string;
	readonly dataDir?: string;
	readonly transport?: ModelTransport;
	/** 远程工作区：给了就换 ssh 载体（宿主 SSH 服务由 `remoteBackend` 注入）。 */
	readonly remote?: RemoteSshTarget;
	/** 沙盒工作区根（给了就换沙盒载体：IO 受限 + exec 拒绝）。 */
	readonly sandboxRoot?: string;
	/** 取数函数（不是数组）：宿主工具可能在计划创建之后才到（`setInternalTools`）。 */
	readonly hostTools: () => readonly InternalMcpToolDef[];
	readonly externalTools?: (cwd: string) => readonly KeelExternalTool[];
	readonly planModePolicy?: HostPlanModePolicy;
	/** 计划模式的只读信任名单（现读驱动设置快照，与审批门禁第三参同源）；不传 = 计划模式只认静态名单。 */
	readonly planModeTrust?: () => HostReadOnlyTrust | undefined;
	readonly delegateModePolicy?: HostDelegatePolicy;
	readonly approvalDecider?: (call: ToolCallContext) => ApprovalPreDecision;
	/** 动作级只读判定（宿主单源，如 `worktree list`）：命中就跳过审批弹窗；第三参是设置快照里的信任名单，第四参是宿主侧工具声明。 */
	readonly readOnlyCall?: (
		toolName: string,
		args: Record<string, unknown>,
		trust?: HostReadOnlyTrust,
		toolDef?: unknown,
	) => boolean;
	readonly approvals: ApprovalBridge;
	readonly subagents: SubagentSinkBridge;
	/** 子代理会话的模型重试设置（与父会话同一份宿主设置）。 */
	readonly retrySettings?: () => { readonly maxRetries?: number } | undefined;
	readonly leases: TranscriptLeaseRegistry;
	/** 下列取数函数都是**惰性**的：计划创建时这些对象可能还不存在。 */
	readonly session: () => AgentSession | null;
	readonly host: () => PluginHost | null;
	readonly model: () => ModelRef | null;
	readonly sink: () => AgentEventSink | null;
}

export interface KeelPlan {
	readonly base: readonly PluginDef[];
	readonly patches: readonly ProfilePatch[];
	readonly hostToolSource: HostToolSource;
	readonly planGate: PlanModeGate | null;
	readonly delegateGate: DelegateModeGate | null;
	/** 工具清单刷新后同步声明索引（`setInternalTools` 重同步等）：只读信任判定按名回取声明。 */
	readonly noteToolEntries: (entries: readonly HostToolEntry[]) => void;
}

export function buildKeelPlan(ctx: KeelPlanContext): KeelPlan {
	// 声明索引（名 → 宿主侧声明）：引擎注册表里的 ToolDef 不带只读元数据，门禁只能按名回取带元数据的声明。
	// 与条目收集同节奏刷新（host 启动 + `noteToolEntries`），避免判定读到旧声明。
	const toolDeclarations = new Map<string, unknown>();
	const noteToolEntries = (entries: readonly HostToolEntry[]): void => {
		toolDeclarations.clear();
		for (const entry of entries) toolDeclarations.set(entry.name, entry);
	};
	const hostToolSource = createHostToolSource(() => {
		const entries = collectHostToolEntries({
			external: ctx.externalTools?.(ctx.cwd) ?? [],
			internal: ctx.hostTools(),
		});
		noteToolEntries(entries);
		return entries;
	});
	const planGate = ctx.planModePolicy
		? createPlanModeGate({
				// 与审批门禁同一条信任接线：信任名单现读设置快照，声明按名回取（插件 ID 信任要读 `readOnlyHint` / `pluginId`）。
				denial: ({ toolName, args }) =>
					ctx.planModePolicy!.denial(toolName, args, {
						trust: ctx.planModeTrust?.(),
						toolDef: toolDeclarations.get(toolName),
					}),
			})
		: null;
	const delegateGate = ctx.delegateModePolicy
		? createDelegateModeGate({ denial: ({ toolName, args }) => ctx.delegateModePolicy!.denial(toolName, args) })
		: null;
	const { base, patches } = buildKeelProfile({
		cwd: ctx.cwd,
		...(ctx.agentDir ? { agentDir: ctx.agentDir } : {}),
		// 边界只认单源（`server/path-boundary.ts` → 「按 OS 顺序跟随链接」的 `isInsideRoots`）：
		// 引擎只定义端口，宿主绑判定；`..` 与工作区内的链接指向区外都会在这里被拒。
		// 隐式 `/tmp` 根与 pi 侧同口径：临时目录是默认写入区，审批放行后写盘不该被边界再挡一刀。
		pathGuard: (target) => isInsideRoots(target, [ctx.cwd, ...implicitApprovalRoots()]),
		...(ctx.remote ? { remoteBackend: createRemoteBackendPlugin(ctx.remote) } : {}),
		...(ctx.sandboxRoot && !ctx.remote
			? {
					sandboxBackend: createSandboxBackendPlugin({
						root: ctx.sandboxRoot,
						pathGuard: (target) => isInsideRoots(target, [ctx.sandboxRoot!]),
					}),
				}
			: {}),
		hostTransport: Boolean(ctx.transport),
		planGate,
		delegateGate,
		hostToolSource,
		...(ctx.readOnlyCall
			? {
					readOnlyCall: ctx.readOnlyCall,
					resolveToolDeclaration: (toolName: string) => toolDeclarations.get(toolName),
				}
			: {}),
		hooks: {
			onPromoteTools: (_sessionId, names) => {
				ctx.session()?.promoteTools(names);
			},
			subagent: {
				getHost: () => ctx.host()!,
				getModel: () => ctx.model() ?? { provider: "pending", id: "default" },
				getCwd: () => ctx.cwd,
				// 子代理是一等 session：自己的转录（有 dataDir 就落盘）+ 父子边写进父日志。
				transcriptFor: ({ sessionId }) =>
					createTranscript({ dataDir: ctx.dataDir, sessionId, cwd: ctx.cwd, leases: ctx.leases }),
				parentTranscript: () => ctx.session()?.transcriptStore,
				callbacks: ctx.subagents.callbacks(() => ctx.session()?.id ?? ""),
				...(ctx.retrySettings ? { getRetrySettings: ctx.retrySettings } : {}),
			},
			decideApproval: (call) => ctx.approvals.decide(call),
			...(ctx.approvalDecider ? { predecideApproval: ctx.approvalDecider } : {}),
			askUser: async (questions, signal) => {
				const sink = ctx.sink();
				if (!sink?.onAskUserQuestions) return CANCELLED;
				return fromQuestionResult(await sink.onAskUserQuestions(toUiQuestions(questions), signal));
			},
		},
	});
	return { base, patches, hostToolSource, planGate, delegateGate, noteToolEntries };
}
