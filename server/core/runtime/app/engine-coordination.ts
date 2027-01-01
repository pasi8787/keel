import { existsSync, statSync } from "node:fs";
import type { ClientRuntime } from "./client-runtime.js";
import type { FrameSender } from "./core-engine.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { newConversationId } from "../kernel/conversation/new-id.js";
import { findSessionFileInRoot } from "../session-search.js";
import type { DispatchSession } from "../engine-service.js";
import type { ServerMessage } from "../../../../shared/protocol.js";
import { findSessionOwner as findElsewhereSessionOwner } from "./engine-elsewhere.js";
import { normalizePathKey } from "../projects-schema.js";
import { sessionIdFromSessionFile } from "../subagent-link.js";
import type { TranscriptClaims } from "./transcript-claims.js";

export function findSessionOwner(
	runtimes: Map<string, ClientRuntime>,
	sockets: ReadonlyMap<string, Set<FrameSender>>,
	sessionFile: string,
	excludeClientId?: string,
): { title: string; isStreaming: boolean; connected: boolean; clientId: string; conversationId: string } | undefined {
	const owner = findElsewhereSessionOwner(runtimes, sockets, sessionFile, excludeClientId ?? "");
	if (!owner) return undefined;
	return {
		title: owner.title,
		isStreaming: owner.isStreaming,
		connected: owner.connected,
		clientId: owner.ownerId,
		conversationId: owner.conversationId,
	};
}

export function findSessionOwnerWithClaims(
	runtimes: Map<string, ClientRuntime>,
	sockets: ReadonlyMap<string, Set<FrameSender>>,
	claims: TranscriptClaims,
	sessionFile: string,
	excludeClientId?: string,
): { title: string; isStreaming: boolean; connected: boolean; clientId: string; conversationId: string } | undefined {
	const owner = claims.ownerOf(sessionFile);
	if (owner) {
		if (excludeClientId && owner.clientId === excludeClientId) return undefined;
		const runtime = runtimes.get(owner.clientId);
		const conv = runtime?.registry.get(owner.conversationId);
		if (conv && conv.meta.sessionFile && normalizePathKey(conv.meta.sessionFile) === normalizePathKey(sessionFile)) {
			return {
				title: conv.meta.title,
				isStreaming: conv.phase === "running",
				connected: (sockets.get(owner.clientId)?.size ?? 0) > 0,
				clientId: owner.clientId,
				conversationId: owner.conversationId,
			};
		}

		claims.release(sessionFile, owner);
	}
	return findSessionOwner(runtimes, sockets, sessionFile, excludeClientId);
}

export interface ParallelProjectPeer {
	clientId: string;
	convId: string;
	title: string;
	isSubagent: boolean;
	sameClient: boolean;
}

export function listParallelProjectPeers(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	sockets: ReadonlyMap<string, Set<FrameSender>>,
	targetCwd: string,
	excludeConvId?: string,
	excludeClientId?: string,
): ParallelProjectPeer[] {
	if (!targetCwd) return [];
	const targetKey = normalizePathKey(targetCwd);
	const peers: ParallelProjectPeer[] = [];
	for (const [cid, rt] of runtimes) {
		const sameClient = excludeClientId !== undefined && cid === excludeClientId;
		if (!sameClient && (sockets.get(cid)?.size ?? 0) === 0) continue;
		for (const other of rt.registry.list()) {
			if (other.id === excludeConvId) continue;
			if (!other.meta.cwd || normalizePathKey(other.meta.cwd) !== targetKey || other.phase !== "running") continue;
			peers.push({
				clientId: cid,
				convId: other.id,
				title: other.meta.title,
				isSubagent: other.meta.kind === "subagent",
				sameClient,
			});
		}
	}
	return peers;
}

export function checkParallelWork(
	deps: {
		runtimes: Map<string, ClientRuntime>;
		sockets: ReadonlyMap<string, Set<FrameSender>>;
		deliverTo: (clientId: string, msg: ServerMessage) => void;
		externalPeers?: Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }>;
	},
	clientId: string,
	conv: Conversation | undefined,
	enabled = true,
): void {
	if (!enabled || !conv || !conv.meta.cwd) return;
	const localPeers = listParallelProjectPeers(deps.runtimes, deps.sockets, conv.meta.cwd, conv.id, clientId);
	const extPeers = deps.externalPeers ?? [];
	const totalPeers = localPeers.length + extPeers.length;
	if (totalPeers === 0) return;
	const shown = [
		...localPeers.map((o) =>
			o.sameClient ? (o.isSubagent ? `本窗口子代理「${o.title}」` : `本窗口「${o.title}」`) : `另一处「${o.title}」`,
		),
		...extPeers.map((o) => (o.isSubagent ? `另一引擎子代理「${o.title}」` : `另一引擎「${o.title}」`)),
	]
		.slice(0, 3)
		.join("、");
	const more = totalPeers > 3 ? `等 ${totalPeers} 处` : "";
	deps.deliverTo(clientId, {
		type: "notice",
		level: "info",
		text: `同项目并行提醒：${shown}${more}正在同一项目运行。你可以继续（适合改不同文件），改动同一文件前请先确认；拿不准就等它跑完。`,
		textEn: `Parallel-work notice: ${shown}${more ? " and more" : ""} running in the same project. You may continue (fine for different files); confirm before touching the same files, or wait for it to finish when unsure.`,
	});
	const notifiedClients = new Set<string>();
	for (const other of localPeers) {
		if (other.sameClient || notifiedClients.has(other.clientId)) continue;
		notifiedClients.add(other.clientId);
		deps.deliverTo(other.clientId, {
			type: "notice",
			level: "info",
			text: `同项目并行提醒：另一处在「${conv.meta.cwd}」开始了对话（「${conv.meta.title}」），可能与你正在跑的任务并行改动同一项目。`,
			textEn: `Parallel-work notice: another window started a conversation ("${conv.meta.title}") in "${conv.meta.cwd}", possibly editing the same project in parallel with your running task.`,
		});
	}
}

export interface CoordinationHost {
	isQuiesced(): boolean;
	attach(clientId: string, send: FrameSender): Promise<DispatchSession>;
	runtimes: Map<string, ClientRuntime>;
	sockets: ReadonlyMap<string, Set<FrameSender>>;
	deliverTo(clientId: string, msg: ServerMessage): void;
	clearOffline(clientId: string): void;
	cleanupRuntime(clientId: string, runtime: ClientRuntime): void;
	notifyExternalRunning(clientId?: string): void;

	parallelReminderEnabled(clientId: string): boolean;

	externalParallelPeers?(cwd: string, convId: string, clientId: string): ExternalParallelPeer[] | undefined;

	ownsSessionFile?(sessionFile: string): boolean;
}

export type ExternalParallelPeer = { title: string; isSubagent?: boolean; sameClient?: boolean };

export function buildCoordination(host: CoordinationHost) {
	return {
		isQuiesced: () => host.isQuiesced(),
		attach: (clientId: string, send: FrameSender) => host.attach(clientId, send),
		runtimes: host.runtimes,
		sockets: host.sockets,
		clearOffline: (clientId: string) => host.clearOffline(clientId),
		cleanupRuntime: (clientId: string, runtime: ClientRuntime) => host.cleanupRuntime(clientId, runtime),
		notifyExternalRunning: () => host.notifyExternalRunning(),
		...(host.ownsSessionFile ? { ownsSessionFile: (file: string) => host.ownsSessionFile!(file) } : {}),
	};
}

export function notifyParallelWork(host: CoordinationHost, clientId: string, conv: Conversation | undefined): void {
	const enabled = host.parallelReminderEnabled(clientId);
	const externalPeers =
		enabled && conv?.meta.cwd ? host.externalParallelPeers?.(conv.meta.cwd, conv.id, clientId) : undefined;
	checkParallelWork(
		{
			runtimes: host.runtimes,
			sockets: host.sockets,
			deliverTo: (cid, msg) => host.deliverTo(cid, msg),
			...(externalPeers ? { externalPeers } : {}),
		},
		clientId,
		conv,
		enabled,
	);
}

export async function chatFromScheduler(
	deps: {
		isQuiesced: () => boolean;
		attach: (clientId: string, send: FrameSender) => Promise<DispatchSession>;
		runtimes: Map<string, ClientRuntime>;
	},
	task: {
		id: string;
		name?: string;
		cwd: string;
		prompt: string;
		model?: string;
		thinkingLevel?: string;
		botId?: string;

		conversationId?: string;

		sessionFile?: string;

		newConversation?: boolean;
	},

	opts: { signal?: AbortSignal } = {},
): Promise<{ ok: boolean; conversationId?: string; sessionFile?: string; error?: string }> {
	const safe = String(task.id ?? "task").replace(/[^A-Za-z0-9_-]/g, "") || "task";
	const clientId = `scheduler:${safe}`;
	const text = String(task.prompt ?? "");
	if (!text.trim()) return { ok: false, error: "触发指令为空" };
	if (deps.isQuiesced()) return { ok: false, error: "服务器正忙（quiesced），请稍后重试" };
	const cwd = String(task.cwd ?? "").trim();
	try {
		if (!cwd || !statSync(cwd).isDirectory()) throw new Error("not-a-dir");
	} catch {
		return { ok: false, error: `目标项目不存在或不是目录：${cwd || "（空）"}` };
	}
	try {
		const cs = await deps.attach(clientId, () => {});
		if (cs.cwd !== cwd) await cs.setCwd(cwd);
		const runtime = deps.runtimes.get(clientId);
		if (!runtime) return { ok: false, error: "无法为定时任务建立执行通道" };
		const botId = String(task.botId ?? "").trim();
		if (botId) {
			await cs.newChat(undefined, false, undefined, true, botId);
		} else if (task.newConversation) {
			const fresh = runtime.openBackgroundConversation({ id: newConversationId(), cwd });
			runtime.registry.activate(fresh.id);
		} else {
			const ownId = String(task.conversationId ?? "").trim() || newConversationId();
			const cached = runtime.registry.get(ownId);

			const gone = Boolean(cached?.meta.sessionFile && !existsSync(cached.meta.sessionFile));
			let resumeFile = !cached && task.sessionFile && existsSync(task.sessionFile) ? task.sessionFile : undefined;
			if (!cached && !resumeFile && !gone) {
				const candidate = await findSessionFileInRoot(ownId, runtime.historyRootFor(cwd));
				if (candidate) resumeFile = candidate;
			}
			const own = gone
				? runtime.openBackgroundConversation({ id: newConversationId(), cwd })
				: (cached ??
					runtime.openBackgroundConversation({
						id: ownId,
						cwd,
						...(resumeFile ? { sessionFile: resumeFile } : {}),
					}));
			runtime.registry.activate(own.id);
		}
		const model = String(task.model ?? "").trim();
		if (model) {
			try {
				await cs.setModel(model);
			} catch (err) {
				return { ok: false, error: `切换模型失败（${model}）：${(err as Error).message}` };
			}
		}
		const thinking = String(task.thinkingLevel ?? "").trim();
		if (thinking) {
			try {
				cs.setThinking(thinking);
			} catch (err) {
				return { ok: false, error: `切换思考强度失败（${thinking}）：${(err as Error).message}` };
			}
		}
		const conv = runtime.registry.activeConv();

		if (conv?.meta.cwd && normalizePathKey(conv.meta.cwd) !== normalizePathKey(cwd)) {
			return {
				ok: false,
				error: `执行对话不在目标项目（${conv.meta.cwd} ≠ ${cwd}），已拒绝在别的对话里执行`,
			};
		}
		const conversationId = conv?.id ?? "";
		const taskTitle = (task.name || "").trim() || (text.length > 30 ? text.slice(0, 30) : text);
		if (conversationId && taskTitle && conv) {
			conv.rename(taskTitle);
		}
		const turn = cs.prompt(text);
		const signal = opts.signal;
		let verdict: Awaited<ReturnType<DispatchSession["prompt"]>> | undefined;
		if (!signal) {
			verdict = await turn;
		} else {
			const stopTurn = (): void => {
				void Promise.resolve(cs.abort?.()).catch(() => {});
			};
			if (signal.aborted) stopTurn();
			else signal.addEventListener("abort", stopTurn, { once: true });
			try {
				verdict = await turn;
			} finally {
				signal.removeEventListener("abort", stopTurn);
			}
		}
		// 提交面把「会话打不开 / 被拒收」这类起轮失败吞成了通知，只有它自己知道那一轮其实没进去；
		// 不把结论取回来，调度回执就会把「没起轮」记成「已完成」（#1270）。
		if (verdict && verdict.ok === false) {
			return { ok: false, error: verdict.error || "起轮失败（这一轮没有开始）" };
		}
		const sessionFile = conv?.meta.sessionFile;
		if (sessionFile && taskTitle) {
			try {
				await runtime.options.persistSessionTitle?.(sessionFile, taskTitle);
			} catch {}
		}
		return { ok: true, conversationId, sessionFile };
	} catch (err) {
		if (opts.signal?.aborted) return { ok: false, error: "本轮已被停止（超时 / 停机）" };
		return { ok: false, error: (err as Error).message };
	}
}

export function releaseSchedulerClient(
	deps: {
		runtimes: Map<string, ClientRuntime>;
		clearOffline: (clientId: string) => void;
		notifyExternalRunning: () => void;
		cleanupRuntime?: (clientId: string, runtime: ClientRuntime) => void;
	},
	taskId: string,
): void {
	const safe = String(taskId ?? "").replace(/[^A-Za-z0-9_-]/g, "") || "task";
	for (const clientId of [`scheduler:${safe}`, `scheduler:wake-${safe}`]) {
		const rt = deps.runtimes.get(clientId);
		if (!rt) continue;
		if (deps.cleanupRuntime) {
			deps.cleanupRuntime(clientId, rt);
		} else {
			deps.runtimes.delete(clientId);
			deps.clearOffline(clientId);
			rt.dispose();
		}
	}
	deps.notifyExternalRunning();
}

export function getConversationInfo(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	conversationId: string,
): { cwd?: string } | undefined {
	for (const runtime of runtimes.values()) {
		const conv = runtime.registry.get(conversationId);
		if (conv) return { cwd: conv.meta.cwd };
	}
	return undefined;
}

export function getConversationInfoBySessionFile(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	sessionFile: string,
): { cwd?: string; conversationId?: string } | undefined {
	const file = String(sessionFile ?? "").trim();
	if (!file) return undefined;
	for (const runtime of runtimes.values()) {
		const conv = runtime.registry.bySessionFile(file);
		if (conv) return { cwd: conv.meta.cwd, conversationId: conv.id };
	}
	return undefined;
}

export interface WakeReceipt {
	ok: boolean;
	conversationId?: string;
	sessionFile?: string;
	resumed?: boolean;
	/** 取消先于投递：这次唤醒被撤回、一次都没投出去（#1295）。 */
	cancelled?: boolean;
	error?: string;
}

/**
 * 按对话 UUID 找出「正在运行、转录确实在盘上、且在同一项目」的活会话。
 *
 * 三条同时成立才算数：跨项目同 UUID、已关闭的会话、没有转录的会话都不算 ——
 * 认不准就宁可不投（调用方按失败处理），也不把别的会话当成原会话去投（#1271）。
 */
function liveConversationsById(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	conversationId: string,
	cwd: string,
): Array<{ runtime: ClientRuntime; conv: Conversation }> {
	const id = String(conversationId ?? "").trim();
	if (!id) return [];
	const cwdKey = cwd ? normalizePathKey(cwd) : "";
	const matches: Array<{ runtime: ClientRuntime; conv: Conversation }> = [];
	for (const runtime of runtimes.values()) {
		const conv = runtime.registry.get(id);
		if (!conv) continue;
		const file = String(conv.meta.sessionFile ?? "").trim();
		if (!file || !existsSync(file)) continue;
		const convCwd = String(conv.meta.cwd ?? "").trim();
		if (cwdKey && (!convCwd || normalizePathKey(convCwd) !== cwdKey)) continue;
		matches.push({ runtime, conv });
	}
	return matches;
}

export async function wakeConversation(
	deps: {
		isQuiesced: () => boolean;
		attach: (clientId: string, send: FrameSender) => Promise<DispatchSession>;
		runtimes: Map<string, ClientRuntime>;
		sockets: ReadonlyMap<string, Set<FrameSender>>;

		ownsSessionFile?: (sessionFile: string) => boolean;
	},
	conversationId: string,
	text: string,
	opts: { sessionFile?: string; cwd?: string; taskId?: string; signal?: AbortSignal } = {},
): Promise<WakeReceipt> {
	if (!text.trim()) return { ok: false, error: "触发指令为空" };
	if (deps.isQuiesced()) return { ok: false, error: "服务器正忙（quiesced），请稍后重试" };
	const settle = async (runtime: ClientRuntime, conv: Conversation, resumed: boolean): Promise<WakeReceipt> => {
		const receipt = await (typeof runtime.deliverNoteWhenIdle === "function"
			? opts.signal
				? runtime.deliverNoteWhenIdle(conv.id, text, { signal: opts.signal })
				: runtime.deliverNoteWhenIdle(conv.id, text)
			: runtime.deliverNote(conv.id, text));
		if (receipt.cancelled) return { ok: false, cancelled: true, error: receipt.error ?? "投递已取消：本次未投递" };
		if (!receipt.ok) return { ok: false, error: receipt.error ?? "投递被拒绝" };
		return {
			ok: true,
			conversationId: conv.id,
			...(conv.meta.sessionFile ? { sessionFile: conv.meta.sessionFile } : {}),
			...(resumed ? { resumed: true } : {}),
		};
	};
	const sessionFile = String(opts.sessionFile ?? "").trim();
	if (sessionFile && deps.ownsSessionFile && !deps.ownsSessionFile(sessionFile)) {
		return { ok: false, error: `转录文件不属于本引擎，拒绝在其上恢复对话：${sessionFile}` };
	}

	const owner = sessionFile ? findElsewhereSessionOwner(deps.runtimes, deps.sockets, sessionFile, "") : null;
	if (owner) {
		const runtime = deps.runtimes.get(owner.ownerId);
		const conv = runtime?.registry.get(owner.conversationId);
		if (runtime && conv) return settle(runtime, conv, false);
	}
	const cwd = String(opts.cwd ?? "").trim();
	if (sessionFile) {
		// 记录里的转录地址会过时（改名 / 压缩换文件 / 升级迁移），对话 UUID 却是稳定的。
		// 按 UUID 在同一项目里唯一确认到活会话后，直接投递给它现在的持有者，回执带上当前地址，
		// 由调用方按「原对话地址回填」规则纠正旧路径（#1271）。
		// 认不出唯一一条就明确失败：不拿别的会话顶替，也不绕过转录互斥去重开同一个文件。
		const live = liveConversationsById(deps.runtimes, conversationId, cwd);
		if (live.length > 1) {
			return {
				ok: false,
				error: `对话 id「${conversationId}」在本引擎的 ${live.length} 个运行中客户端里都存在，无法唯一确认是哪一条（防串台）；请在定时任务面板重新绑定原对话`,
			};
		}
		const single = live[0];
		if (single) {
			const recordedId = sessionIdFromSessionFile(sessionFile);
			if (!recordedId || recordedId.toLowerCase() !== String(conversationId).toLowerCase()) {
				return {
					ok: false,
					error: `转录地址与对话 id 不一致，无法确认是同一条会话（防串台）：${sessionFile}`,
				};
			}
			return settle(single.runtime, single.conv, false);
		}
	}
	if (!sessionFile) {
		const matches: Array<{ runtime: ClientRuntime; conv: Conversation }> = [];
		for (const runtime of deps.runtimes.values()) {
			const conv = runtime.registry.get(conversationId);
			if (conv) matches.push({ runtime, conv });
		}
		if (matches.length > 1) {
			return {
				ok: false,
				error: `对话 id「${conversationId}」在本引擎的 ${matches.length} 个客户端里都存在，没有转录文件无法确定是哪一条（防串台）；请在定时任务面板重新绑定原对话`,
			};
		}
		if (matches.length === 1) return settle(matches[0].runtime, matches[0].conv, false);
		return { ok: false, error: "原对话已不在运行中，也没有记录转录文件" };
	}

	try {
		if (!existsSync(sessionFile)) return { ok: false, error: `转录文件不存在：${sessionFile}` };
		const safe = String(opts.taskId ?? "task").replace(/[^A-Za-z0-9_-]/g, "") || "task";
		const clientId = `scheduler:wake-${safe}`;
		const cs = await deps.attach(clientId, () => {});
		if (cwd && cs.cwd !== cwd) await cs.setCwd(cwd);
		const runtime = deps.runtimes.get(clientId);
		if (!runtime) return { ok: false, error: "无法为定时任务建立恢复通道" };
		const conv = runtime.registry.bySessionFile(sessionFile) ?? runtime.openBackgroundConversation({ sessionFile });
		return await settle(runtime, conv, true);
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
