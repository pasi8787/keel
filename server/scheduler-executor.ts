import { executeScheduledCanvas } from "./canvas/canvas-scheduled-task.js";
import type { CanvasOrchestrator } from "./canvas/canvas-orchestrator.js";
import { pick } from "./i18n.js";
import type { NotificationPushInput } from "./notifications.js";
import { deliverScheduledRun, type SchedulerWakeReceipt } from "./scheduler-delivery.js";
import type { SchedulerExecutor, SchedulerStore, SchedulerTask } from "./scheduler-tasks.js";

export interface SchedulerWakeEngine {
	getConversation?: (id: string) => { cwd?: string } | undefined;

	getConversationBySessionFile?: (sessionFile: string) => { cwd?: string; conversationId?: string } | undefined;
	wakeConversation?: (
		id: string,
		text: string,
		opts?: { sessionFile?: string; cwd?: string; taskId?: string; lang?: string; signal?: AbortSignal },
	) => Promise<SchedulerWakeReceipt | undefined>;

	chatFromScheduler?: (
		task: {
			id: string;
			name?: string;
			cwd: string;
			prompt: string;
			model?: string;
			thinkingLevel?: string;
			botId?: string;

			newConversation?: boolean;
		},
		opts?: { signal?: AbortSignal; lang?: string },
	) => Promise<{ ok: boolean; conversationId?: string; sessionFile?: string; error?: string }>;
}

export interface SchedulerEngineHolder {
	engine: string;
	service: unknown;
}

export interface SchedulerExecutorDeps {
	dataDir: string;

	canvas: Pick<CanvasOrchestrator, "runAll" | "stopAll">;

	store: () => SchedulerStore;

	engines: () => SchedulerEngineHolder[];

	ensureEngine: (engine: string) => SchedulerWakeEngine;
	notice: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
	publish: (notification: NotificationPushInput) => void;

	lang?: () => string;
}

export function createSchedulerExecutor(deps: SchedulerExecutorDeps): SchedulerExecutor {
	const lang = (): string => deps.lang?.() ?? "zh";
	return async (task, ctx) => {
		const signal = ctx?.signal;
		if (signal?.aborted) {
			return { ok: false, error: pick(lang(), "任务已中止", "Task aborted") };
		}
		if (task.target === "canvas") {
			const res = await executeScheduledCanvas(deps.dataDir, deps.canvas, task, { signal });
			if (!signal?.aborted) publishResult(deps, task, res);
			return res;
		}
		const engineId = String(task.engine ?? "").trim() || "pi";
		const target = deps.ensureEngine(engineId);
		if (typeof target.chatFromScheduler !== "function" && typeof target.wakeConversation !== "function") {
			return {
				ok: false,
				error: pick(
					lang(),
					`所选引擎「${engineId}」不支持定时任务`,
					`Engine "${engineId}" does not support scheduled tasks`,
				),
			};
		}
		const conversationId = String(task.conversationId ?? "");
		const sessionFile = String(task.sessionFile ?? "").trim();
		const holders = deps.engines();

		const holder =
			(sessionFile
				? holders.find((entry) =>
						Boolean((entry.service as SchedulerWakeEngine).getConversationBySessionFile?.(sessionFile)),
					)
				: undefined) ??
			holders.find(
				(entry) =>
					Boolean(conversationId.trim()) &&
					typeof (entry.service as SchedulerWakeEngine).getConversation === "function" &&
					Boolean((entry.service as SchedulerWakeEngine).getConversation?.(conversationId)),
			);
		const holderSvc = (holder?.service ?? null) as SchedulerWakeEngine | null;
		const result = await deliverScheduledRun(
			task,
			{
				lang,

				runCwd: (t) => {
					const file = String(t.sessionFile ?? "").trim();
					if (file) {
						const byFile =
							holderSvc?.getConversationBySessionFile?.(file) ?? target.getConversationBySessionFile?.(file);
						const cwd = String(byFile?.cwd ?? "").trim();
						if (cwd) return cwd;
					}
					const id = String(t.conversationId ?? "").trim();
					if (!id) return undefined;
					const cwd = holderSvc?.getConversation?.(id)?.cwd ?? target.getConversation?.(id)?.cwd;
					return String(cwd ?? "").trim() || undefined;
				},
				wake: async (o) => {
					const opts = {
						...(o.sessionFile ? { sessionFile: o.sessionFile } : {}),
						cwd: o.cwd,
						taskId: o.taskId,
						lang: lang(),
						...(o.signal ? { signal: o.signal } : {}),
					};
					let triedHolder = false;
					if (holderSvc?.wakeConversation) {
						triedHolder = true;
						const receipt = await holderSvc.wakeConversation(o.conversationId, o.text, opts);
						if (receipt) return receipt;
					}

					if (!holder && !String(o.sessionFile ?? "").trim()) {
						return {
							ok: false,
							error: pick(
								lang(),
								"原对话已关闭，且没有可恢复的转录地址",
								"The original conversation is closed and has no recoverable transcript address",
							),
						};
					}

					if ((!holder || (holder.engine === engineId && !triedHolder)) && target.wakeConversation) {
						const receipt = await target.wakeConversation(o.conversationId, o.text, opts);
						if (receipt) return receipt;
					}
					return {
						ok: false,
						error: pick(
							lang(),
							`原对话已不在运行中（${engineId} 无法按转录恢复）`,
							`The original conversation is not running (engine "${engineId}" cannot resume from transcript)`,
						),
					};
				},
				headless: (t) =>
					target.chatFromScheduler
						? target.chatFromScheduler(
								{
									id: t.id,
									name: t.name,
									cwd: t.cwd,
									prompt: t.prompt,
									model: t.model,
									thinkingLevel: t.thinkingLevel,
									...(t.botId ? { botId: t.botId } : {}),
									...(t.conversationId ? { conversationId: t.conversationId } : {}),
									...(t.newConversationPerRun ? { newConversation: true } : {}),
								},
								{ signal, lang: lang() },
							)
						: Promise.resolve({
								ok: false,
								error: pick(
									lang(),
									`所选引擎「${engineId}」不支持运行定时任务`,
									`Engine "${engineId}" cannot run scheduled tasks`,
								),
							}),
				notice: (level, text, textEn) => deps.notice(level, text, textEn),
			},
			{ signal },
		);
		if (signal?.aborted) {
			return { ok: false, error: result.error || pick(lang(), "任务已中止", "Task aborted") };
		}
		const nextAddress = addressToPersist(task, result);
		if (nextAddress) {
			try {
				await deps.store().rebind(task.id, {
					...(nextAddress.sessionFile !== undefined ? { sessionFile: nextAddress.sessionFile } : {}),
					...(nextAddress.conversationId !== undefined ? { conversationId: nextAddress.conversationId } : {}),
				});
			} catch {}
		}
		publishResult(deps, task, result);
		return result;
	};
}

function addressToPersist(
	task: SchedulerTask,
	result: Awaited<ReturnType<SchedulerExecutor>>,
): { conversationId?: string; sessionFile?: string } | null {
	if (!result.ok) return null;

	if (task.newConversationPerRun) return null;
	if (!task.ownConversation) return result.backfill ?? null;
	const next = {
		...(result.conversationId ? { conversationId: result.conversationId } : {}),
		...(result.sessionFile ? { sessionFile: result.sessionFile } : {}),
	};
	if (!next.conversationId && !next.sessionFile) return null;
	const unchanged =
		(next.conversationId ?? "") === (task.conversationId ?? "") &&
		(next.sessionFile ?? "") === (task.sessionFile ?? "");
	return unchanged ? null : next;
}

function publishResult(
	deps: SchedulerExecutorDeps,
	task: SchedulerTask,
	result: Awaited<ReturnType<SchedulerExecutor>>,
): void {
	try {
		const taskLabel = String(task.name ?? "").trim() || task.id;
		const targetConvId = result.conversationId || task.conversationId || undefined;
		const targetSessionFile = result.sessionFile || task.sessionFile || undefined;
		const L = deps.lang?.() ?? "zh";

		const title = result.ok
			? result.accepted
				? pick(L, `定时任务已投递：${taskLabel}`, `Scheduled task delivered: ${taskLabel}`)
				: pick(L, `定时任务已完成：${taskLabel}`, `Scheduled task completed: ${taskLabel}`)
			: pick(L, `定时任务执行失败：${taskLabel}`, `Scheduled task failed: ${taskLabel}`);
		deps.publish({
			title,
			body: result.error ? result.error : task.prompt.slice(0, 160),
			level: result.ok ? "success" : "error",
			sourceKind: task.botId ? "bot" : "scheduler",
			sourceId: task.botId || task.id,
			sourceName: task.botId ? `Bot · ${task.botId}` : pick(L, "定时任务", "Scheduled task"),
			target:
				targetConvId || targetSessionFile
					? {
							kind: "conversation",
							taskId: task.id,
							...(targetConvId ? { conversationId: targetConvId } : {}),
							...(targetSessionFile ? { sessionFile: targetSessionFile } : {}),
							...(task.cwd ? { cwd: task.cwd } : {}),
						}
					: task.botId
						? { kind: "bot", botId: task.botId }
						: { kind: "view", view: "scheduler" },
		});
	} catch {}
}
