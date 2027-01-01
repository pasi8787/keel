import type { NoteStructured } from "../contracts/session.js";

export type { NoteStructured };

export interface NoteDeliveryReceipt {
	ok: boolean;
	state: "started" | "delivered" | "queued" | "missed";
	/**
	 * 取消先于投递：这一次唤醒被上层撤回，**确实一次都没投出去**（区别于「结果未知」）。
	 * 上层据此报「已取消」，不必再按「可能已受理」保守处理（#1295）。
	 */
	cancelled?: boolean;
	error?: string;
}

interface CustomMessageCapable {
	sendCustomMessage?(
		message: { customType: string; content: unknown; display: boolean; details?: unknown },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void>;
}

export async function deliverStructuredNote(
	session: CustomMessageCapable,
	text: string,
	structured: NoteStructured,
): Promise<void> {
	const send = session.sendCustomMessage;
	if (typeof send !== "function") throw new Error("core: this engine cannot append custom messages");
	await send.call(
		session,
		{
			customType: structured.customType,
			content: [{ type: "text", text }],
			display: true,
			...(structured.details === undefined ? {} : { details: structured.details }),
		},

		{ triggerTurn: structured.triggerTurn === true },
	);
}
