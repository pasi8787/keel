import type { AttachmentsPort } from "../contracts/attachments.js";
import type { TurnInput, TurnPromptDisposition, TurnSubmitVerdict } from "../contracts/session.js";
import type { TransportPort } from "../contracts/ports.js";
import type { Conversation, ConversationRegistry, QueueKind } from "../kernel/conversation/index.js";
import type { TurnRunner } from "../domains/turns/index.js";
import type { QueuedMessageEntry } from "../../../../shared/queue-utils.js";
import { PromptIdempotencyGate } from "../../../../shared/prompt-idempotency.js";
import { splitQuotedPrompt } from "../../../../shared/text-quote.js";
import { applyPromptAutoTitle } from "./host-frames.js";
import { isCompactionRejection, PromptParking, type ParkedDeliveryPolicy } from "./prompt-parking.js";
import { noteCompactionExternalInput } from "./session-compaction.js";
import { TurnGatedError, turnGateOf } from "../domains/turns/index.js";
import type { SessionRegistry } from "./session-registry.js";

interface QueueDispositionRecorder {
	onDisposition(disposition: TurnPromptDisposition): void;
	clearPending(): void;
}

function createQueueDispositionRecorder(
	conv: Conversation,
	kind: QueueKind,
	turn: TurnInput,
	changed: () => void,
): QueueDispositionRecorder {
	const entryOpts = {
		...(turn.clientId ? { clientId: turn.clientId } : {}),
		...(turn.queuedImages?.length ? { images: turn.queuedImages } : {}),
		...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
	};
	const pendingToken = conv.queues.registerPending(kind, turn.text, entryOpts);
	let queued: { id: string } | undefined;
	const clearPending = (): void => {
		conv.queues.discardPending(pendingToken);
		if (!queued) return;
		conv.queues.remove(kind, { id: queued.id });
		queued = undefined;
	};
	return {
		onDisposition(disposition) {
			if (disposition === "queued") {
				queued = conv.queues.confirmQueued(kind, turn.text, entryOpts, pendingToken);
			} else {
				clearPending();
			}
			changed();
		},
		clearPending,
	};
}

export interface TurnSubmissionOptions {
	registry: ConversationRegistry<Conversation>;
	sessions?: SessionRegistry;
	turns: TurnRunner;
	publisher: { request(): void };
	transport: TransportPort;
	attachments?: () => AttachmentsPort | undefined;
	turnInFlight: Set<string>;
	isDisposed(): boolean;
	pushConversations(): void;
	createConversation(): Conversation;
	flushConversation(conv: Conversation): void;
	onTurnError?(conversationId: string, error: unknown): void;
}

/** 用户输入的提交面：当前轮、SDK 实际入队回执、智能混合打断与撤回后的队列重建都收在这里。 */
export class TurnSubmission {
	private readonly parking = new PromptParking();
	private readonly interrupting = new Set<string>();
	private readonly idempotency = new PromptIdempotencyGate();
	private readonly draining = new Map<string, Promise<boolean>>();

	constructor(private readonly options: TurnSubmissionOptions) {}

	async submit(input: string | TurnInput, queue?: boolean, target?: Conversation): Promise<TurnSubmitVerdict> {
		return this.submitWithPolicy(input, queue === true ? "queue" : "direct", target);
	}

	private async submitWithPolicy(
		input: string | TurnInput,
		policy: ParkedDeliveryPolicy,
		target?: Conversation,
	): Promise<TurnSubmitVerdict> {
		const queue = policy === "queue";
		if (this.options.isDisposed()) return { ok: false, error: "core: client runtime is disposed" };
		const turn = typeof input === "string" ? { text: input, visibleText: input } : input;
		const conv = target ?? this.options.registry.activeConv() ?? this.options.createConversation();
		if (turnGateOf(conv) === "compacting") {
			// 压缩期间收到的输入会压后再投：它已经算「接管了方向」，收尾时不再自动续接旧 checkpoint。
			noteCompactionExternalInput(conv);
			this.parking.park(conv.id, turn, this.options.transport, policy);
			return { ok: true };
		}
		if (policy !== "notice" && !this.idempotency.claim(conv.id, turn.clientId)) return { ok: true };
		this.options.turnInFlight.add(conv.id);
		applyPromptAutoTitle(conv, turn.visibleText ?? turn.text);
		this.options.pushConversations();
		const kind: QueueKind = queue ? "followUp" : "steer";
		let recorder: QueueDispositionRecorder | undefined;
		try {
			const sessions = this.options.sessions;
			if (!sessions) throw new Error("core: session registry is not wired");
			const opened = await sessions.ensure(conv);
			const shouldHybridAbort =
				policy === "direct" &&
				conv.phase === "running" &&
				conv.queues.total() === 0 &&
				!this.options.turns.hasActiveTool(conv.id) &&
				!this.interrupting.has(conv.id) &&
				typeof opened.session.abort === "function";
			if (shouldHybridAbort) {
				this.interrupting.add(conv.id);
				try {
					await opened.session.abort!();
					await this.options.turns.whenIdle(conv.id);
				} finally {
					this.interrupting.delete(conv.id);
				}
			}
			recorder = createQueueDispositionRecorder(conv, kind, turn, () => {
				// 排队 / 收尾态变化也要推会话行（侧栏「运行」脉冲不能等下一次快照或点击）。
				this.options.pushConversations();
				this.request();
			});
			await this.options.turns.start(conv, opened.session, turn, {
				deliverAs: kind,
				onDisposition: recorder.onDisposition,
			});
			return { ok: true };
		} catch (error) {
			recorder?.clearPending();
			if (isCompactionRejection(error) || error instanceof TurnGatedError) {
				this.idempotency.release(conv.id, turn.clientId);
				noteCompactionExternalInput(conv);
				this.parking.park(conv.id, turn, this.options.transport, policy);
				return { ok: true };
			}
			if (this.options.onTurnError) this.options.onTurnError(conv.id, error);
			else console.error("[core] turn failed:", error);
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		} finally {
			this.options.turnInFlight.delete(conv.id);
			this.options.flushConversation(conv);
		}
	}

	/** 取走本次压缩期攒下的输入并重投；返回是否真的排空了一条（调用方据此决定要不要自动续接）。 */
	async drainParked(conversationId: string): Promise<boolean> {
		// 同一次压缩的排空点有两处（`compaction_end` 订阅与手动压缩收尾），共用同一个结果：
		// 否则第二次看到队列已空就当成「没有新输入」，压缩收尾会再自动续接一轮旧任务（#1272）。
		const inflight = this.draining.get(conversationId);
		if (inflight) return inflight;
		const running = this.drainParkedOnce(conversationId);
		this.draining.set(conversationId, running);
		try {
			return await running;
		} finally {
			if (this.draining.get(conversationId) === running) this.draining.delete(conversationId);
		}
	}

	private async drainParkedOnce(conversationId: string): Promise<boolean> {
		const conv = this.options.registry.get(conversationId);
		if (!conv || turnGateOf(conv) !== "open" || this.options.isDisposed()) return false;
		const batch = this.parking.drainBatch(conversationId);
		if (batch.length === 0) return false;
		let delivered = false;
		for (let i = 0; i < batch.length; i++) {
			const parked = batch[i]!;
			if (turnGateOf(conv) !== "open" || this.options.isDisposed()) {
				this.parking.requeueFront(conversationId, batch.slice(i));
				break;
			}
			noteCompactionExternalInput(conv);
			const verdict = await this.submitWithPolicy(parked.input, parked.policy, conv);
			if (!verdict.ok) {
				this.parking.requeueFront(conversationId, batch.slice(i));
				break;
			}
			delivered = true;
		}
		return delivered;
	}

	/**
	 * 门关时唯一的去处（`TurnRunner.deliver()` 的 `park` 口）：留队，等 `compaction_end` 的排空点重投。
	 * 返回 false = 这条对话已经不收输入（退役 / 已摘），调用方如实报 `missed`。
	 */
	park(conversationId: string, input: string | TurnInput, policy: ParkedDeliveryPolicy = "notice"): boolean {
		if (this.options.isDisposed()) return false;
		const conv = this.options.registry.get(conversationId);
		if (!conv || turnGateOf(conv) === "closed") return false;
		const turn = typeof input === "string" ? { text: input, visibleText: input } : input;
		noteCompactionExternalInput(conv);
		this.parking.park(conversationId, turn, this.options.transport, policy);
		return true;
	}

	async removeQueued(
		kind: QueueKind,
		text: string,
		index?: number,
		id?: string,
		conversationId?: string,
	): Promise<void> {
		const conv = conversationId ? this.options.registry.get(conversationId) : this.options.registry.activeConv();
		if (!conv) throw new Error("Queue conversation is no longer available");
		if (!conv.queues.remove(kind, { id, text, index })) return;
		this.options.pushConversations();
		const opened = this.options.sessions?.get(conv.id);
		if (!opened?.session.clearQueue) {
			this.request();
			return;
		}
		try {
			await this.rewrite(opened.session, conv);
		} finally {
			this.request();
		}
	}

	private request(): void {
		if (!this.options.isDisposed()) this.options.publisher.request();
	}

	private async rewrite(session: Parameters<TurnRunner["start"]>[1], conv: Conversation): Promise<void> {
		const survivors: Record<QueueKind, QueuedMessageEntry[]> = {
			steer: [...conv.queues.entries("steer")],
			followUp: [...conv.queues.entries("followUp")],
		};
		const clearQueue = session.clearQueue;
		if (!clearQueue) return;
		conv.queues.beginRewrite();
		try {
			clearQueue.call(session);
			conv.queues.replace("steer", survivors.steer);
			conv.queues.replace("followUp", survivors.followUp);
			for (const kind of ["steer", "followUp"] as const) {
				for (const entry of survivors[kind]) {
					const input: TurnInput = {
						text: entry.text,
						visibleText: splitQuotedPrompt(entry.text).text.trim(),
						...(entry.images?.length ? { queuedImages: [...entry.images] } : {}),
						...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
					};
					const images = entry.images?.length
						? await this.options.attachments?.()?.hydrateImages(entry.images, (level, text, textEn) => {
								if (!this.options.transport.isClosed())
									this.options.transport.send({ type: "notice", level, text, textEn });
							})
						: undefined;
					if (images?.length) input.images = images;
					await this.options.turns.start(conv, session, input, { deliverAs: kind });
				}
			}
		} finally {
			conv.queues.endRewrite();
		}
	}
}
