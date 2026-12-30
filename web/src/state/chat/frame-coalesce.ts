import type { ServerMessage } from "../../types";

type SnapshotDelta = Extract<ServerMessage, { type: "snapshot_delta" }>;

/**
 * 把「同一个对话、rev 首尾相接」的两帧增量帧并成一帧。
 *
 * 增量帧带的是**全量 light 状态** + `appended` 追加消息，所以合并只需要：
 * 取后一帧的 state（它已经是最新的），baseRev 用前一帧的，appended 顺序拼接。
 * 有 cacheOnly 标记不同、对话不同、rev 断链 —— 都不合并（返 null，调用方先冲干净再收）。
 */
export function mergeSnapshotDeltas(a: SnapshotDelta, b: SnapshotDelta): SnapshotDelta | null {
	if (a.conversationId !== b.conversationId) return null;
	if (Boolean(a.cacheOnly) !== Boolean(b.cacheOnly)) return null;
	if (a.rev !== b.baseRev) return null;
	return {
		...b,
		baseRev: a.baseRev,
		appended: a.appended.length > 0 ? [...a.appended, ...b.appended] : b.appended,
	};
}

export interface FrameCoalescerOptions {
	deliver: (msg: ServerMessage) => void;

	schedule?: (run: () => void) => () => void;
}

function defaultSchedule(run: () => void): () => void {
	let raf = 0;
	let timer: ReturnType<typeof setTimeout> | null = null;
	const fire = () => {
		if (raf) {
			cancelAnimationFrame(raf);
			raf = 0;
		}
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		run();
	};
	const visible = typeof document === "undefined" || document.visibilityState !== "hidden";
	if (visible && typeof requestAnimationFrame === "function") {
		raf = requestAnimationFrame(fire);
	}
	// 隐藏页（手机锁屏 / 切到后台）里 rAF 不跑，用定时器兜底，绝不让一帧卡在缓冲里。
	timer = setTimeout(fire, 24);
	return fire;
}

/**
 * 帧合并器：手机 + 隧道这类高延迟链路上，服务端 60ms 一帧的快照是**成簇**到达的。
 * 一帧一次 dispatch 会让整棵消息树连渲好几次（中间那些拍用户根本看不清，只看到跳）。
 * 这里把连续增量帧并成一帧，每个动画帧最多落地一次。
 */
export class FrameCoalescer {
	private pending: SnapshotDelta | null = null;
	private cancel: (() => void) | null = null;
	private readonly deliver: (msg: ServerMessage) => void;
	private readonly schedule: (run: () => void) => () => void;

	constructor(options: FrameCoalescerOptions) {
		this.deliver = options.deliver;
		this.schedule = options.schedule ?? defaultSchedule;
	}

	get hasPending(): boolean {
		return this.pending !== null;
	}

	push(msg: ServerMessage): void {
		if (msg.type !== "snapshot_delta") {
			this.flush();
			this.deliver(msg);
			return;
		}
		if (this.pending) {
			const merged = mergeSnapshotDeltas(this.pending, msg);
			if (merged) {
				this.pending = merged;
				return;
			}
			this.flush();
		}
		this.pending = msg;
		if (!this.cancel) this.cancel = this.schedule(() => this.flush());
	}

	flush(): void {
		const cancel = this.cancel;
		this.cancel = null;
		cancel?.();
		const pending = this.pending;
		if (!pending) return;
		this.pending = null;
		this.deliver(pending);
	}
}
