import { keelFallbackCapabilities } from "./keel-capabilities.js";
import { hostDelegatePolicy } from "../delegate-bridge.js";
import { hostPlanModePolicy } from "../plan-mode-bridge.js";
import type { HostReadOnlyTrust } from "../readonly-bridge.js";
import type { ClientStateStore } from "../client-state.js";
import type { BackgroundTaskService } from "../background-task-service.js";
import { EngineSeatService } from "../universal/engine-seat-service.js";
import { KeelAgentDriver, type KeelExternalTool } from "./keel-driver.js";

export class KeelAgentService extends EngineSeatService {
	constructor(opts: {
		cwd: string;
		dataDir: string;
		agentDir?: string;
		stateStore?: ClientStateStore;
		backgroundTasks?: BackgroundTaskService;
		internalMcpUrl?: () => string | null;

		remoteFor?: (cwd: string) => import("./keel-ssh-backend.js").RemoteSshTarget | null;

		sandboxRootFor?: (cwd: string) => string | null;

		approvalDecider?: (
			call: import("../../keel-engine/src/index.js").ToolCallContext,
		) => { readonly action: "allow" | "deny"; readonly reason?: string } | null;
		/** 审批规则库工厂（优先于 `approvalDecider`）：按对话 cwd 与根现场构建评测器。 */
		createApprovalDecider?: (env: {
			readonly cwd: () => string;
			readonly approvalExtraRoots: () => readonly string[];
		}) => (
			call: import("../../keel-engine/src/index.js").ToolCallContext,
		) => { readonly action: "allow" | "deny"; readonly reason?: string } | null;
		/** 动作级只读判定（宿主单源，如 `worktree list`）：命中就跳过审批弹窗；第三参是设置快照里的信任名单，第四参是宿主侧工具声明。 */
		readOnlyCall?: (
			toolName: string,
			args: Record<string, unknown>,
			trust?: HostReadOnlyTrust,
			toolDef?: unknown,
		) => boolean;
	}) {
		let serviceRef: KeelAgentService | null = null;
		super({
			cwd: opts.cwd,
			dataDir: opts.dataDir,
			agentDir: opts.agentDir,
			stateStore: opts.stateStore,
			backgroundTasks: opts.backgroundTasks,
			internalMcpUrl: opts.internalMcpUrl,
			engine: "keel",
			createDriver: (cwd: string) => {
				const remote = opts.remoteFor?.(cwd) ?? null;
				const sandboxRoot = remote ? null : (opts.sandboxRootFor?.(cwd) ?? null);
				return new KeelAgentDriver(cwd, {
					dataDir: opts.dataDir,
					agentDir: opts.agentDir,
					...(remote ? { remote } : {}),
					...(sandboxRoot ? { sandbox: { root: sandboxRoot } } : {}),
					getExternalTools: (targetCwd) => (serviceRef?.pluginToolsProvider?.(targetCwd) ?? []) as KeelExternalTool[],
					getSettings: () => opts.stateStore?.getSettings("__default__"),

					planModePolicy: hostPlanModePolicy,
					delegateModePolicy: hostDelegatePolicy,
					...(opts.approvalDecider ? { approvalDecider: opts.approvalDecider } : {}),
					...(opts.createApprovalDecider ? { createApprovalDecider: opts.createApprovalDecider } : {}),
					...(opts.readOnlyCall ? { readOnlyCall: opts.readOnlyCall } : {}),
				});
			},
			capabilities: keelFallbackCapabilities(),
		});
		serviceRef = this;
	}
}
