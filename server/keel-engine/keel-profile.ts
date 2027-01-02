import {
	createApprovalPlugin,
	createAskUserPlugin,
	createCodemodePlugin,
	createDefaultKeelPlugins,
	createSubagentPlugin,
	createToolSearchPlugin,
	isReadOnlyTool,
	type ApprovalPluginOptions,
	type AskUserPluginOptions,
	type HostToolSource,
	type ModeGate,
	type PathGuard,
	type PluginDef,
	type ProfilePatch,
	type ShellResolver,
	type SubagentPluginOptions,
} from "../../keel-engine/src/index.js";
import { resolveToolShell } from "../bg-tasks/shell.js";
import type { HostReadOnlyTrust } from "../readonly-bridge.js";

export interface KeelProfileHooks {
	readonly onPromoteTools: (sessionId: string, names: readonly string[]) => void;

	readonly subagent: SubagentPluginOptions;

	readonly decideApproval: ApprovalPluginOptions["decide"];

	readonly predecideApproval?: ApprovalPluginOptions["predecide"];

	readonly askUser: AskUserPluginOptions["ask"];
}

export interface KeelProfileInput {
	readonly cwd: string;
	readonly agentDir?: string;

	readonly pathGuard: PathGuard;

	readonly shell?: ShellResolver;

	readonly hostTransport: boolean;
	readonly planGate: ModeGate | null;
	readonly delegateGate: ModeGate | null;
	readonly hostToolSource: HostToolSource;

	readonly remoteBackend?: PluginDef;

	readonly sandboxBackend?: PluginDef;
	/** 动作级只读判定（宿主单源，如 `worktree list`）：命中就跳过审批弹窗；第三参是设置快照里的信任名单，第四参是宿主侧工具声明。 */
	readonly readOnlyCall?: (
		toolName: string,
		args: Record<string, unknown>,
		trust?: HostReadOnlyTrust,
		toolDef?: unknown,
	) => boolean;
	/** 按工具名取宿主侧工具声明（带 `readOnlyHint` / `pluginId` 只读元数据），供只读信任判定读插件信任。 */
	readonly resolveToolDeclaration?: (toolName: string) => unknown;
	readonly hooks: KeelProfileHooks;
}

export function buildKeelProfile(input: KeelProfileInput): {
	base: readonly PluginDef[];
	patches: readonly ProfilePatch[];
} {
	const base = createDefaultKeelPlugins({
		cwd: input.cwd,
		pathGuard: input.pathGuard,

		shell: input.shell ?? resolveToolShell,
		transport: { agentDir: input.agentDir },
	});
	if (input.remoteBackend && input.sandboxBackend) {
		throw new Error("exec-backend replaced twice: remoteBackend and sandboxBackend are mutually exclusive");
	}
	const backendOverride = input.remoteBackend ?? input.sandboxBackend;
	const patches: ProfilePatch[] = [
		{
			source: "keel-driver",
			...(backendOverride ? { replace: { "exec-backend": backendOverride } } : {}),
			...(input.hostTransport ? { disable: ["transport-pi-ai"] } : {}),
			insert: [
				createToolSearchPlugin({
					onPromote: (sessionId, names) => input.hooks.onPromoteTools(sessionId, names),
				}),
				createCodemodePlugin(),
				input.hostToolSource.plugin,

				...(input.planGate ? [input.planGate.plugin] : []),
				...(input.delegateGate ? [input.delegateGate.plugin] : []),
				createSubagentPlugin(input.hooks.subagent),
				createApprovalPlugin({
					decide: (call) => input.hooks.decideApproval(call),
					...(input.hooks.predecideApproval ? { predecide: input.hooks.predecideApproval } : {}),
					// 工具级只读走引擎单源 `isReadOnlyTool`（capabilities / readOnly 标记），
					// 动作级（如 `worktree list`）由宿主单源判定；两者任一命中就不弹窗。
					// predecide 在此之前：显式 deny 规则仍然拦得住只读动作（deny 优先不变）。
					shouldGate: (call) =>
						!isReadOnlyTool(call.tool) &&
						!input.readOnlyCall?.(call.tool.name, call.args, undefined, input.resolveToolDeclaration?.(call.tool.name)),
				}),
				createAskUserPlugin({ ask: input.hooks.askUser }),
			],
		},
	];
	return { base, patches };
}
