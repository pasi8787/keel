import type { NoteDeliveryReceipt } from "./note-delivery.js";

interface ConversationLike {
	id: string;
	phase: string;
}

interface NoteWhenIdleRuntime {
	disposed: boolean;
	registry: { get(conversationId: string): ConversationLike | undefined };
	turns: { whenIdle(conversationId: string): Promise<void> };
	deliverNote(conversationId: string, text: string): Promise<NoteDeliveryReceipt>;
}

export interface NoteWhenIdleOptions {
	/**
	 * 取消信号（定时任务的预算到点 / 受理等待超时 / 停机）。
	 *
	 * 只取消**还没投出去**的唤醒：等待空闲期间收到取消就当场释放，这一次的投递次数为 0；
	 * 已经交给会话（`deliverNote` 已发出）之后不再假装能撤回——那是「结果未知」，
	 * 由上层保持不自动重投，不打断正在跑的那一轮（#1295）。
	 */
	signal?: AbortSignal;
}

const CANCELLED = Symbol("cancelled");

/** 等一个不认 signal 的 Promise，但取消时立刻收手（悬挂的那一半结果丢弃，不再触发投递）。 */
async function untilCancelled<T>(work: Promise<T>, signal?: AbortSignal): Promise<T | typeof CANCELLED> {
	if (!signal) return await work;
	if (signal.aborted) {
		void work.catch(() => {});
		return CANCELLED;
	}
	let onAbort: (() => void) | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<typeof CANCELLED>((resolve) => {
				onAbort = () => resolve(CANCELLED);
				signal.addEventListener("abort", onAbort, { once: true });
			}),
		]);
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

function cancelledReceipt(): NoteDeliveryReceipt {
	return { ok: false, state: "missed", cancelled: true, error: "投递已取消（预算到点 / 停机）：本次未投递" };
}

export async function deliverNoteWhenIdle(
	runtime: unknown,
	conversationId: string,
	text: string,
	options: NoteWhenIdleOptions = {},
): Promise<NoteDeliveryReceipt> {
	const host = runtime as NoteWhenIdleRuntime;
	const signal = options.signal;
	if (signal?.aborted) return cancelledReceipt();
	const conv = host.registry.get(conversationId);
	if (host.disposed || !conv) return host.deliverNote(conversationId, text);
	while (!host.disposed && conv.phase === "running") {
		const waited = await untilCancelled(host.turns.whenIdle(conv.id), signal);
		if (waited === CANCELLED) return cancelledReceipt();
		if (signal?.aborted) return cancelledReceipt();
		await untilCancelled(new Promise<void>((resolve) => setTimeout(resolve, 0)), signal);
		if (signal?.aborted) return cancelledReceipt();
	}
	if (conv.phase !== "idle" && conv.phase !== "running") {
		return { ok: false, state: "missed", error: `core: note rejected: ${conversationId} is ${conv.phase}` };
	}
	return host.deliverNote(conversationId, text);
}
