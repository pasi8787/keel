import type { TransportPort } from "../contracts/ports.js";
import type { TurnInput } from "../contracts/session.js";

const MAX_PARKED = 64;

/**
 * 压缩暂存时的原始投递策略：
 * - notice：系统/子代理通知等旁述，回投用 steer 送达，绝不触发主动打断（abort）；
 * - queue：用户显式排队（followUp），回投绝不转 steer、绝不 abort；
 * - direct：用户立即发送，回投保留原有立即发送语义（含主动打断判断）。
 */
export type ParkedDeliveryPolicy = "notice" | "queue" | "direct";

export interface ParkedPrompt {
	input: TurnInput;
	policy: ParkedDeliveryPolicy;
}

export class PromptParking {
	private readonly queues = new Map<string, ParkedPrompt[]>();

	park(
		conversationId: string,
		input: TurnInput,
		transport: TransportPort,
		policy: ParkedDeliveryPolicy = "notice",
	): void {
		const queue = this.queues.get(conversationId) ?? [];
		if (queue.length >= MAX_PARKED) {
			transport.send({
				type: "notice",
				level: "warning",
				text: "对话待发消息积压过多，这条没有排队。",
				textEn: "Too many pending messages for this conversation; this one was not queued.",
			});
			return;
		}
		this.queues.set(conversationId, [
			...queue,
			{
				input: {
					...input,
					...(input.images?.length ? { images: [...input.images] } : {}),
					...(input.queuedImages?.length ? { queuedImages: [...input.queuedImages] } : {}),
					...(input.attachments?.length ? { attachments: [...input.attachments] } : {}),
				},
				policy,
			},
		]);

		transport.send({
			type: "prompt_queued",
			conversationId,
			text: input.visibleText ?? input.text,
			...(input.clientId ? { clientId: input.clientId } : {}),
		});
		transport.send({
			type: "notice",
			level: "info",
			text: "上下文压缩进行中：消息已排队，压缩结束后会自动发送。",
			textEn: "Context compaction in progress: message queued and will be sent when it finishes.",
		});
	}

	/** 按 FIFO 顺序每次取一条（保留各自投递策略），不跨策略合并文本与 clientId。 */
	takeNext(conversationId: string): ParkedPrompt | undefined {
		const queue = this.queues.get(conversationId);
		if (!queue?.length) return undefined;
		const head = queue.shift()!;
		if (queue.length === 0) this.queues.delete(conversationId);
		else this.queues.set(conversationId, queue);
		return head;
	}

	drainBatch(conversationId: string): ParkedPrompt[] {
		const queue = this.queues.get(conversationId) ?? [];
		this.queues.delete(conversationId);
		return queue;
	}

	requeueFront(conversationId: string, items: readonly ParkedPrompt[]): void {
		if (items.length === 0) return;
		this.queues.set(conversationId, [...items, ...(this.queues.get(conversationId) ?? [])]);
	}

	has(conversationId: string): boolean {
		return (this.queues.get(conversationId)?.length ?? 0) > 0;
	}
}

export { isCompactionRejection } from "../domains/turns/gate.js";
