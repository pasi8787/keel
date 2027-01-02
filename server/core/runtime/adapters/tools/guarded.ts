import {
	createBashToolDefinition,
	createLocalBashOperations,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { withToolGuard, makeLateToolGuard, type AskApprovalFn, type ToolGuardHook } from "../../tool-guards.js";
import type { ApprovalRule } from "../../approval-rules.js";
import type { ToolAuditRecordFn } from "../../approval-audit.js";
import type { ServerLang } from "../../i18n.js";
import type { RemoteSdkOperationsFactory } from "../../contracts/remote-ops.js";
import type { BackgroundPort, BashAbortRegistry } from "../../contracts/background.js";
import { bgJobRow } from "../../bg-job-row.js";
import { resolveBackgroundTimeoutSec, withDefaultBashTimeout } from "./bash-timeout.js";
import { resolveShellPath } from "./bash-shell.js";
import { BASH_DESCRIPTION, BASH_PARAMETERS, BASH_PROMPT_GUIDELINES, BASH_PROMPT_SNIPPET } from "./bash-prompt.js";
import { applyHeadTail } from "./bash-output.js";

export interface GuardedToolOptions {
	cwd: string;
	getLang: () => ServerLang;
	askApproval: AskApprovalFn;
	getRoots?: () => string[];
	/** 只进审批规则求值的额外根（用户自存 allowRoots）；不构成工具层边界。 */
	getApprovalExtraRoots?: () => string[];
	/** 审批决策审计（#722）：宿主注入的单源写者；缺省 = 不落审计。 */
	onAudit?: ToolAuditRecordFn;
	getRules?: () => ApprovalRule[] | undefined;
	isApprovalEnabled?: () => boolean;
	conversationId?: () => string | undefined;

	bashKills?: BashAbortRegistry;

	background?: () => BackgroundPort | undefined;

	terminalBash?: () => import("../../contracts/terminal-bash.js").TerminalBashTool | undefined;

	guard?: () => ToolGuardHook | undefined;
}

export function withBashAbortHandle(
	def: ToolDefinition,
	options: { kills: BashAbortRegistry; conversationId?: () => string | undefined },
): ToolDefinition {
	const run = def.execute as (...args: unknown[]) => unknown;
	return {
		...def,
		execute: (async (...args: unknown[]) => {
			const handle = options.kills.register(options.conversationId?.());
			if (!handle) return run(...args);
			const upstream = args[2];
			const signal = upstream instanceof AbortSignal ? AbortSignal.any([upstream, handle.signal]) : handle.signal;
			try {
				return await run(args[0], args[1], signal, args[3], args[4]);
			} finally {
				handle.release();
			}
		}) as ToolDefinition["execute"],
	};
}

export const PARALLEL_CLAIM_EDIT_GUIDELINE =
	"In a shared project, claim the paths you are about to write (claim_files) so a parallel run can steer around you";

function withClaimGuidance<T extends { promptGuidelines?: readonly string[] }>(def: T): T {
	const existing = Array.isArray(def.promptGuidelines) ? def.promptGuidelines : [];
	if (existing.includes(PARALLEL_CLAIM_EDIT_GUIDELINE)) return def;
	return { ...def, promptGuidelines: [...existing, PARALLEL_CLAIM_EDIT_GUIDELINE] } as T;
}

export function createGuardedBuiltinTools(
	options: GuardedToolOptions & { remoteOpsOf?: RemoteSdkOperationsFactory },
): ToolDefinition[] {
	const remoteOps = options.remoteOpsOf?.(options.cwd);

	const baseBash = createBashToolDefinition(options.cwd, {
		operations: (remoteOps?.bash ?? createLocalBashOperations({ shellPath: resolveShellPath(options.cwd) })) as never,
	});

	const modelFace = {
		description: BASH_DESCRIPTION,
		promptSnippet: BASH_PROMPT_SNIPPET,
		promptGuidelines: BASH_PROMPT_GUIDELINES,
		parameters: BASH_PARAMETERS,
	};

	const terminalBash = options.terminalBash?.();
	const bash: ToolDefinition = terminalBash
		? ({ ...terminalBash, ...modelFace } as unknown as ToolDefinition)
		: {
				...(baseBash as ToolDefinition),
				...modelFace,
				execute: async (toolCallId, params, signal, onUpdate, ctx) => {
					const raw = (params ?? {}) as {
						command?: string;
						timeout?: number;
						background?: boolean;
						waitMs?: number;
						notificationTimeoutSec?: number;
						head?: number;
						tail?: number;
					};
					const bg = options.background?.();
					const command = String(raw.command ?? "").trim();

					const timeoutSec = resolveBackgroundTimeoutSec(raw.timeout);
					const notificationTimeoutSec =
						typeof raw.notificationTimeoutSec === "number" &&
						Number.isFinite(raw.notificationTimeoutSec) &&
						raw.notificationTimeoutSec > 0
							? Math.floor(raw.notificationTimeoutSec)
							: 0;

					if (raw.background === true) {
						if (!command) throw new Error("background=true requires a non-empty command");

						if (remoteOps) {
							throw new Error(
								"background=true is not supported on remote SSH workspaces: background jobs are supervised on the host machine only. " +
									"Start long-lived remote processes detached yourself and keep a log (e.g. `nohup <command> > /tmp/<name>.log 2>&1 & echo $!`), then read that log; they do not appear under background tasks.",
							);
						}
						if (!bg?.startJob) throw new Error("background=true is unavailable on this server");
						const job = await bg.startJob({
							command,
							cwd: options.cwd,
							label: command,
							timeoutSec,
							notificationTimeoutSec,
							...(options.conversationId?.() ? { origin: options.conversationId() } : {}),
						});
						const text = [
							`Started in the background: job ${job.id}, pid ${job.pid}.`,
							`Log file: ${job.logPath}`,
							`Use bg_task(action="status"/"kill", jobId="${job.id}") to inspect or stop. You will be notified automatically when it exits.`,
							job.head ? `Captured output:\n${job.head}` : "(no output yet)",
						].join("\n");
						return {
							content: [{ type: "text", text }],
							details: {
								background: true,
								jobId: job.id,
								pid: job.pid,
								logPath: job.logPath,

								job: bgJobRow(job),
							},
						} as never;
					}

					const waitMs =
						typeof raw.waitMs === "number" && Number.isFinite(raw.waitMs) && raw.waitMs > 0
							? Math.floor(raw.waitMs)
							: 0;

					if (waitMs > 0 && remoteOps) {
						throw new Error(
							"waitMs is not supported on remote SSH workspaces: the command runs in the foreground until it exits. Pass a larger timeout instead.",
						);
					}
					if (waitMs > 0 && bg?.runJobWithWait && !remoteOps) {
						if (!command) throw new Error("command must be non-empty");
						const res = await bg.runJobWithWait({
							command,
							cwd: options.cwd,
							label: command,
							timeoutSec,
							notificationTimeoutSec,
							waitMs,
							...(signal ? { signal } : {}),
							...(options.conversationId?.() ? { origin: options.conversationId() } : {}),
						});
						if (res.completed) {
							const exit = res.job.exitCode;
							const body = res.output.trim() || "(no output)";
							if (exit !== null && exit !== 0) {
								throw new Error(`Command exited with code ${exit}\n${body}`);
							}
							return {
								content: [{ type: "text", text: body }],
								details: { exitCode: exit ?? 0, jobId: res.job.id },
							} as never;
						}

						if (res.aborted) {
							return {
								content: [
									{
										type: "text",
										text: `Command aborted after waitMs=${waitMs}; the process was stopped and nothing is left in the background.`,
									},
								],
								details: { background: false, aborted: true, jobId: res.job.id },
							} as never;
						}
						const text = [
							`Command exceeded waitMs=${waitMs} and moved to background: job ${res.job.id}, pid ${res.job.pid}.`,
							`Log file: ${res.job.logPath}`,
							`Use bg_task(action="status"/"kill", jobId="${res.job.id}") to inspect or stop. You will be notified automatically when it exits.`,
							res.output.trim() ? `Captured output:\n${res.output.trim()}` : "(no output yet)",
						].join("\n");
						return {
							content: [{ type: "text", text }],
							details: {
								background: true,
								promoted: true,
								jobId: res.job.id,
								pid: res.job.pid,
								logPath: res.job.logPath,

								job: bgJobRow(res.job),
							},
						} as never;
					}

					const result = (await baseBash.execute(
						toolCallId,
						withDefaultBashTimeout(raw) as never,
						signal,
						onUpdate,
						ctx,
					)) as { content?: Array<{ type: string; text?: string }> };

					if ((raw.head || raw.tail) && result?.content?.[0]?.text != null) {
						result.content[0].text = applyHeadTail(result.content[0].text, raw.head, raw.tail, options.getLang());
					}
					return result as never;
				},
			};
	const write = withClaimGuidance(
		createWriteToolDefinition(options.cwd, remoteOps ? { operations: remoteOps.write as never } : undefined),
	);
	const edit = withClaimGuidance(
		createEditToolDefinition(options.cwd, remoteOps ? { operations: remoteOps.edit as never } : undefined),
	);

	const guard = options.guard ? makeLateToolGuard(options.guard) : undefined;
	const common = {
		guard,
		conversationId: options.conversationId,
		getLang: options.getLang,
		cwd: options.cwd,
		getRoots: options.getRoots,
		getApprovalExtraRoots: options.getApprovalExtraRoots,
		getRules: options.getRules,
		isApprovalEnabled: options.isApprovalEnabled,
		askApproval: options.askApproval,
		onAudit: options.onAudit,
	};

	const killableBash = options.bashKills
		? withBashAbortHandle(bash as ToolDefinition, {
				kills: options.bashKills,
				...(options.conversationId ? { conversationId: options.conversationId } : {}),
			})
		: (bash as ToolDefinition);
	const tools: ToolDefinition[] = [
		withToolGuard(killableBash, { ...common, toolName: "bash" }),
		withToolGuard(write as ToolDefinition, { ...common, toolName: "write" }),
		withToolGuard(edit as ToolDefinition, { ...common, toolName: "edit" }),
	];
	if (remoteOps) {
		if (remoteOps.read) {
			const read = createReadToolDefinition(options.cwd, { operations: remoteOps.read as never });
			tools.push(withToolGuard(read as ToolDefinition, { ...common, toolName: "read" }));
		}
		if (remoteOps.ls) {
			tools.push(createLsToolDefinition(options.cwd, { operations: remoteOps.ls as never }) as ToolDefinition);
		}
		if (remoteOps.find) {
			tools.push(createFindToolDefinition(options.cwd, { operations: remoteOps.find as never }) as ToolDefinition);
		}
		if (remoteOps.grepExecute) {
			const grepExecute = remoteOps.grepExecute;
			const baseGrep = createGrepToolDefinition(options.cwd);
			tools.push({
				...(baseGrep as ToolDefinition),
				execute: async (_toolCallId, params) => {
					const text = await grepExecute((params ?? {}) as Parameters<typeof grepExecute>[0]);
					return { content: [{ type: "text", text }], details: undefined } as never;
				},
			});
		}
		if (remoteOps.bash) {
			const powershell = createPowerShellToolDefinition(options.cwd, {
				operations: remoteOps.bash as never,
			}) as unknown as ToolDefinition & {
				execute: (...args: unknown[]) => Promise<unknown>;
			};
			tools.push({
				...powershell,

				execute: (id: unknown, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) =>
					powershell.execute(id, withDefaultBashTimeout((params ?? {}) as object) as never, signal, onUpdate, ctx),
			} as ToolDefinition);
		}
	}
	return tools;
}

export const GUARDED_BUILTIN_NAMES = ["bash", "write", "edit"] as const;
