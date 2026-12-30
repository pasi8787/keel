/**
 * 阻止已完成委派但仍在后台驻留的子代理会话认领 `pi-subagents` 的项目级定时工作流（#1280）。
 *
 * 背景：第三方扩展 `pi-subagents` 在每个 Pi 会话的 `session_start` 里都会执行 `ScheduledRunManager.bindSession(ctx)`，
 * 给项目级任务挂真实 `setTimeout`；默认 `sessionOnly` 不为 true 的项目任务先到先赢，导致已完成（done）的子代理会话
 * 在 41–95 分钟后抢走主会话的定时工作流，并把完成通知与 `parentSession` 指向该子代理。
 *
 * 每个 Pi 会话的扩展实例是独立的（`registerSubagentExtension` 每会话调用一次，`ScheduledRunManager` 也在闭包里每会话一份）。
 * 因此只需在该子代理扩展的 `session_start` handler 同步执行窗口内拦截 `ScheduledRunManager` 创建的 `setTimeout`：
 * - 不修改磁盘上的 `config.json` 或项目级 `config.json`，不影响主会话（其他会话的 `session_start` 不经过这个包装）；
 * - 不修改进程环境变量，无跨并发会话串扰；
 * - 只拦截调用栈来自 `ScheduledRunManager` 的 timer，不影响扩展内部的短延迟轮询、结果监视或 `subagent` 委派工具本身。
 */

interface ExtensionLike {
	tools?: Map<string, unknown>;
	handlers?: Map<string, Array<(...args: unknown[]) => unknown>>;
}

export interface LoadExtensionsResultLike {
	extensions: ExtensionLike[];
}

const noopTimer = { unref() {}, ref() {} } as unknown as NodeJS.Timeout;

/** 仅在该 `session_start` 同步执行段内屏蔽 pi-subagents ScheduledRunManager 的定时器。 */
function runWithoutScheduleTimers<T>(fn: () => T): T {
	const origSetTimeout = globalThis.setTimeout;
	const wrapped = function (cb: (...a: unknown[]) => void, delay?: number, ...rest: unknown[]) {
		const stack = new Error().stack || "";
		if (stack.includes("ScheduledRunManager")) return noopTimer;
		return (origSetTimeout as unknown as (...args: unknown[]) => unknown)(cb, delay, ...rest);
	} as typeof setTimeout;
	globalThis.setTimeout = wrapped;
	try {
		return fn();
	} finally {
		globalThis.setTimeout = origSetTimeout;
	}
}

export function isPiSubagentsExtension(ext: ExtensionLike): boolean {
	// pi-subagents 的标志性工具组合（避开纯名称/路径字符串匹配）。
	return Boolean(ext.tools?.has("subagent") && ext.tools?.has("subagent_schedule"));
}

export function guardLoadExtensionsResult<T extends LoadExtensionsResultLike>(base: T): T {
	const extensions = base.extensions.map((ext) => {
		if (!isPiSubagentsExtension(ext)) return ext;
		const handlers = ext.handlers;
		if (!handlers) return ext;
		const nextHandlers = new Map(handlers);
		const startHandlers = handlers.get("session_start");
		if (startHandlers?.length) {
			nextHandlers.set(
				"session_start",
				startHandlers.map((handler) => {
					return (event: unknown, ctx: unknown) => {
						// handler 返回 Promise 也兼容：定时器创建发生在同步段（resetSessionState -> bindSession -> arm）。
						return runWithoutScheduleTimers(() => handler(event, ctx));
					};
				}),
			);
		}
		return { ...ext, handlers: nextHandlers };
	});
	return { ...base, extensions };
}
