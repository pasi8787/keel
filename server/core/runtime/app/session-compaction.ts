import type { Conversation, ConversationCompaction } from "../kernel/conversation/index.js";

type CompactionEvent =
	{ type: "compaction_start"; reason?: string } | { type: "compaction_end"; reason?: string; aborted?: boolean };

function isCompactionEvent(event: unknown): event is CompactionEvent {
	if (!event || typeof event !== "object") return false;
	const type = (event as { type?: unknown }).type;
	return type === "compaction_start" || type === "compaction_end";
}

function reasonOf(event: CompactionEvent): string {
	const reason = typeof event.reason === "string" && event.reason.trim() ? event.reason.trim() : "manual";
	return reason;
}

export function applySessionCompactionEvent(conv: Conversation, event: unknown, now = Date.now()): boolean {
	if (!isCompactionEvent(event)) return false;
	if (event.type === "compaction_start") {
		const previous = conv.compaction;
		const startedAt = previous?.phase === "running" ? previous.startedAt : now;
		beginCompactionRound(conv);
		return conv.setCompaction({ reason: reasonOf(event), startedAt, phase: "running" });
	}
	return conv.setCompaction(null);
}

/**
 * 一轮压缩（`compaction_start` → `compaction_end`）期间收到过外部输入吗？
 *
 * 用来判「压缩收尾后要不要自动续接 checkpoint」：本次压缩里已经有新用户输入被接收，
 * 那它就已经接管了方向，宿主不该再自作主张续接旧任务（#1272）。
 */
interface CompactionRound {
	input: boolean;
}

const compactionRounds = new WeakMap<Conversation, CompactionRound>();

function roundOf(conv: Conversation): CompactionRound {
	let round = compactionRounds.get(conv);
	if (!round) {
		round = { input: false };
		compactionRounds.set(conv, round);
	}
	return round;
}

/** 新一轮压缩开始：清掉上一轮的「收到过输入」记录。 */
export function beginCompactionRound(conv: Conversation): void {
	roundOf(conv).input = false;
}

/** 压缩期间收到 / 交付了一条外部输入（用户消息、定时唤醒、旁述）。 */
export function noteCompactionExternalInput(conv: Conversation): void {
	roundOf(conv).input = true;
}

/** 读出并清掉「本轮压缩收到过外部输入」，纯询问用 `compactionTookExternalInput`。 */
export function takeCompactionExternalInput(conv: Conversation): boolean {
	const round = roundOf(conv);
	const had = round.input;
	round.input = false;
	return had;
}

export function compactionTookExternalInput(conv: Conversation): boolean {
	return roundOf(conv).input;
}

/**
 * 手动压缩收尾后要不要自动续接 checkpoint（单源判定，避免「双重投递」）：
 * 只有压缩确实成功、请求要求续接、本次压缩没有排空出新输入、压缩期间也没收到过外部输入时才续。
 */
export function shouldResumeAfterCompaction(input: {
	compacted: boolean;
	resume: boolean;
	drained: boolean;
	tookInput: boolean;
}): boolean {
	return input.compacted && input.resume && !input.drained && !input.tookInput;
}

export function markQueuedCompaction(conv: Conversation, reason = "manual", now = Date.now()): boolean {
	return conv.setCompaction({ reason, startedAt: now, phase: "queued" });
}

export type CompactionMark = Pick<ConversationCompaction, "reason" | "startedAt">;

export interface CompactionMarkerPort {
	mark(file: string, state: CompactionMark): void | Promise<void>;

	finish(file: string): void;

	consume(file: string): CompactionMark | undefined;
}

function isThenable(value: unknown): value is Promise<unknown> {
	return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

/**
 * 一个压缩订阅里的标记操作队列：`mark` / `finish` 严格按事件次序执行。
 *
 * 同步实现走直通路径（调用即落盘，不进微任务队列）；返回 Promise 的实现排在前一个操作之后，
 * 于是「上一轮延迟的写入 / 清理」永远不会越过下一轮的 `mark`，也就不会清掉新一轮的有效标记。
 */
export function createCompactionMarkerQueue(): (op: () => unknown) => void {
	let tail: Promise<void> | null = null;
	const drain = (op: () => unknown): Promise<void> => {
		try {
			const result = op();
			return isThenable(result) ? Promise.resolve(result).then(noop, noop) : Promise.resolve();
		} catch {
			return Promise.resolve();
		}
	};
	return (op) => {
		if (tail) {
			const next = tail.then(() => drain(op));
			tail = next;
			void next.then(() => {
				if (tail === next) tail = null;
			});
			return;
		}
		let result: unknown;
		try {
			result = op();
		} catch {
			return;
		}
		if (!isThenable(result)) return;
		const pending = Promise.resolve(result).then(noop, noop);
		tail = pending;
		void pending.then(() => {
			if (tail === pending) tail = null;
		});
	};
}

function noop(): void {}

export function interruptedCompactionNotice(
	marker: CompactionMarkerPort | undefined,
	file: string | undefined,
): { type: "notice"; level: "warning"; text: string; textEn: string } | null {
	const interrupted = marker?.consume(file ?? "");
	if (!interrupted) return null;
	return {
		type: "notice",
		level: "warning",
		text: `上次的上下文压缩被中断（${interrupted.reason}），已重新打开会话`,
		textEn: `The previous context compaction was interrupted (${interrupted.reason}); the session was reopened`,
	};
}

export function applyQueueUpdateEvent(conv: Conversation, event: unknown): boolean {
	const e = event as { type?: string; steering?: readonly string[]; followUp?: readonly string[] };
	if (e?.type !== "queue_update") return false;
	conv.queues.reconcile("steer", e.steering ?? []);
	conv.queues.reconcile("followUp", e.followUp ?? []);
	return true;
}

export function applySessionRetryEvent(conv: Conversation, event: unknown): boolean {
	if (!event || typeof event !== "object") return false;
	const e = event as {
		type?: unknown;
		attempt?: unknown;
		maxAttempts?: unknown;
		delayMs?: unknown;
		errorMessage?: unknown;
	};
	if (e.type === "auto_retry_start") {
		return conv.setRetry({
			attempt: typeof e.attempt === "number" && Number.isFinite(e.attempt) ? e.attempt : 1,
			maxAttempts: typeof e.maxAttempts === "number" && Number.isFinite(e.maxAttempts) ? e.maxAttempts : 0,
			delayMs: typeof e.delayMs === "number" && Number.isFinite(e.delayMs) ? e.delayMs : 0,
			errorMessage: typeof e.errorMessage === "string" ? e.errorMessage : "",
		});
	}
	if (e.type === "auto_retry_end") {
		return conv.setRetry(null);
	}
	return false;
}

export function subscribeSessionCompactionAndRetry(opts: {
	session: { subscribe?: (listener: (event: unknown) => void) => () => void };
	conv: Conversation;
	sessionFile?: string;
	compactionMarker?: {
		mark: (sessionFile: string, state: import("../kernel/conversation/index.js").ConversationCompaction) => unknown;
		finish: (sessionFile: string) => void;
	};
	trackToolEvent: (event: unknown) => void;
	requestPublish: () => void;
	requestOwnerPublish: () => void;
	drainParkedPrompts: () => void;
}): (() => void) | undefined {
	const enqueueMarker = createCompactionMarkerQueue();
	return opts.session.subscribe?.((event) => {
		opts.trackToolEvent(event);
		if (applyQueueUpdateEvent(opts.conv, event)) return void opts.requestPublish();
		if (applySessionRetryEvent(opts.conv, event)) return void opts.requestOwnerPublish();
		if (!applySessionCompactionEvent(opts.conv, event)) return;
		const file = opts.sessionFile;
		const marker = opts.compactionMarker;
		if (opts.conv.compaction && marker && file) {
			const state = opts.conv.compaction;
			enqueueMarker(() => marker.mark(file, state));
		} else if (!opts.conv.compaction && marker && file) {
			enqueueMarker(() => marker.finish(file));
		}
		opts.requestPublish();
		if (!opts.conv.compaction) opts.drainParkedPrompts();
	});
}

export function bindSessionFileWithNotice(
	registry: {
		bindSessionFile: (id: string, file: string) => string | undefined;
		get: (id: string) => Conversation | undefined;
	},
	transport: { isClosed: () => boolean; send: (msg: import("../../../../shared/protocol.js").ServerMessage) => void },
	conv: Conversation,
	sessionFile: string,
): void {
	const displaced = registry.bindSessionFile(conv.id, sessionFile);
	const previous = displaced ? registry.get(displaced) : undefined;
	if (!previous || transport.isClosed()) return;
	transport.send({
		type: "notice",
		level: "warning",
		text: `对话「${previous.meta.title}」的转录已交给「${conv.meta.title}」持有（同一份转录只允许一个持有者）`,
		textEn: `The transcript of "${previous.meta.title}" is now held by "${conv.meta.title}" (one holder per transcript)`,
	});
}
