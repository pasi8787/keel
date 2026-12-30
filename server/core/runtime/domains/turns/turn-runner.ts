import type { ConversationId } from "../../contracts/ids.js";
import type { ClockPort } from "../../contracts/ports.js";
import type { TurnAgentMessage } from "../../contracts/turns.js";
import type {
	TurnCapableSession,
	TurnEvents,
	TurnInput,
	TurnOutcome,
	TurnPromptDisposition,
	TurnStartOptions,
} from "../../contracts/session.js";
import type { HostTurnContext } from "../../contracts/host-tools.js";
import { TurnContextLedger } from "../../contracts/turn-context.js";
import type { TurnContextNote } from "../../contracts/turn-context.js";
import type { Conversation } from "../../kernel/conversation/index.js";
import { lastAssistantError } from "./entries.js";
import { feedSteer, feedTurn, isSessionRetiredError } from "./feed.js";
import { attachTurnContext } from "./turn-context.js";
import { isCompactionRejection, TurnGatedError, turnGateOf } from "./gate.js";

export type TurnDeliveryState = "delivered" | "queued" | "started" | "missed";

export interface TurnDeliveryReceipt {
	state: TurnDeliveryState;

	error?: string;
}

export interface TurnDeliverOptions {
	onBeforeStart?: () => void;

	park?(conversationId: string, input: string | TurnInput, policy?: "notice" | "queue" | "direct"): boolean;
	deliveryPolicy?: "notice" | "queue" | "direct";
}

export class TurnRejectedError extends Error {
	readonly code = "turn_rejected" as const;

	constructor(conversationId: ConversationId, reason: string) {
		super(`conversation ${conversationId} rejected the turn: ${reason}`);
		this.name = "TurnRejectedError";
	}
}

export interface TurnRunnerDeps {
	clock: ClockPort;
	events?: TurnEvents;

	turnContextFor?(conversationId: string): HostTurnContext | undefined;
}

export class TurnRunner {
	private readonly streaming = new Set<string>();

	private readonly abortedRuns = new Set<string>();
	private readonly idleWaiters = new Map<string, Array<() => void>>();
	private readonly activeTools = new Map<string, Set<string>>();

	private readonly turnContext = new TurnContextLedger();

	constructor(private readonly deps: TurnRunnerDeps) {}

	isStreaming(conversationId: string): boolean {
		return this.streaming.has(conversationId);
	}

	trackToolEvent(conversationId: string, event: unknown): void {
		if (!event || typeof event !== "object") return;
		const ev = event as { type?: unknown; toolCallId?: unknown };
		if (ev.type === "tool_execution_start" && typeof ev.toolCallId === "string" && ev.toolCallId) {
			let set = this.activeTools.get(conversationId);
			if (!set) {
				set = new Set<string>();
				this.activeTools.set(conversationId, set);
			}
			set.add(ev.toolCallId);
			return;
		}
		if (ev.type === "tool_execution_end" && typeof ev.toolCallId === "string" && ev.toolCallId) {
			const set = this.activeTools.get(conversationId);
			if (set) {
				set.delete(ev.toolCallId);
				if (set.size === 0) this.activeTools.delete(conversationId);
			}
			return;
		}
		if (ev.type === "agent_settled") {
			if ((ev as { aborted?: unknown }).aborted === true) this.abortedRuns.add(conversationId);
			this.activeTools.delete(conversationId);
			return;
		}
		if (ev.type === "agent_end") {
			this.activeTools.delete(conversationId);
		}
	}

	hasActiveTool(conversationId: string): boolean {
		return (this.activeTools.get(conversationId)?.size ?? 0) > 0;
	}

	whenIdle(conversationId: string): Promise<void> {
		if (!this.streaming.has(conversationId)) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const waiters = this.idleWaiters.get(conversationId) ?? [];
			waiters.push(resolve);
			this.idleWaiters.set(conversationId, waiters);
		});
	}

	async start(
		conv: Conversation,
		session: TurnCapableSession,
		input: string | TurnInput,
		opts?: TurnStartOptions,
	): Promise<TurnOutcome> {
		this.assertAcceptsTurns(conv);
		this.assertGateOpen(conv);

		const pending = conv.phase === "running" ? undefined : this.resolveTurnContext(conv, session);
		if (conv.phase === "running") {
			if (!opts?.deliverAs) {
				throw new TurnRejectedError(conv.id, `a turn is already running in phase ${conv.phase}`);
			}
			const clientId = typeof input === "string" ? undefined : input.clientId;
			await feedTurn(session, attachTurnContext(session, input, pending), {
				deliverAs: opts.deliverAs,
				onDisposition: (next) => {
					if (next !== "queued") conv.queues.noteDelivery(clientId);
					opts.onDisposition?.(next);
				},
			});
			return "done";
		}
		if (conv.phase !== "idle")
			throw new TurnRejectedError(conv.id, `conversation cannot start a turn in phase ${conv.phase}`);

		const at = this.deps.clock.now();
		conv.beginTurn(at);

		const controllerId = typeof input === "string" ? undefined : input.controllerId;
		if (controllerId) conv.claimControl(controllerId, at);
		this.setStreaming(conv.id, true, at);
		let outcome: TurnOutcome = "failed";
		let failure: unknown;
		let finalOutcome: TurnOutcome | undefined;
		let disposition: TurnPromptDisposition | undefined;
		let ownsTurn = true;

		let pendingNote = pending;
		const consumeNote = (): void => {
			if (!pendingNote) return;
			this.turnContext.commit(conv.id, pendingNote);
			pendingNote = undefined;
		};
		try {
			await feedTurn(session, attachTurnContext(session, input, pendingNote), {
				deliverAs: opts?.deliverAs ?? "steer",
				onDisposition: (next) => {
					consumeNote();
					disposition = next;
					if (next !== "queued") conv.queues.noteDelivery(typeof input === "string" ? undefined : input.clientId);
					opts?.onDisposition?.(next);
				},
			});
			consumeNote();
			ownsTurn = disposition !== "queued";
			outcome = "done";
		} catch (error) {
			failure = error;
			throw error;
		} finally {
			if (ownsTurn) finalOutcome = this.settle(conv, session, outcome, failure);
			else this.release(conv);
		}
		return finalOutcome ?? outcome;
	}

	async steer(
		conv: Conversation,
		session: TurnCapableSession,
		input: string | TurnInput,
		opts?: { onDisposition?(disposition: TurnPromptDisposition): void },
	): Promise<void> {
		this.assertAcceptsTurns(conv);
		this.assertGateOpen(conv);
		if (conv.phase !== "running") {
			throw new TurnRejectedError(conv.id, `steer needs a running turn, phase is ${conv.phase}`);
		}
		const clientId = typeof input === "string" ? undefined : input.clientId;
		await feedSteer(session, input, {
			onDisposition: (next) => {
				if (next !== "queued") conv.queues.noteDelivery(clientId);
				opts?.onDisposition?.(next);
			},
		});
	}

	private resolveTurnContext(conv: Conversation, session: TurnCapableSession): TurnContextNote | undefined {
		const port = this.deps.turnContextFor?.(conv.id);
		if (!port) return undefined;
		let text: string | undefined;
		try {
			text = port({ messages: session.messages ?? [] });
		} catch {
			return undefined;
		}

		return this.turnContext.noteFor(conv.id, text);
	}

	async deliver(
		conv: Conversation,
		session: TurnCapableSession,
		input: string | TurnInput,
		opts?: TurnDeliverOptions,
	): Promise<TurnDeliveryReceipt> {
		const gate = turnGateOf(conv);
		if (gate === "closed") return { state: "missed", error: `conversation ${conv.id} is ${conv.phase}` };
		if (gate === "compacting") return this.parkReceipt(conv, input, opts);
		if (conv.phase === "idle") return this.startReceipt(conv, session, input, opts);
		if (conv.phase !== "running") return { state: "missed", error: `conversation ${conv.id} is ${conv.phase}` };

		let disposition: TurnPromptDisposition | undefined;
		try {
			await this.steer(conv, session, input, {
				onDisposition: (next) => {
					disposition = next;
				},
			});
		} catch (error) {
			if (isSessionRetiredError(error)) return { state: "missed", error: messageOf(error) };

			if (error instanceof TurnGatedError || isCompactionRejection(error)) return this.parkReceipt(conv, input, opts);
			throw error;
		}
		return { state: disposition === "queued" ? "queued" : "delivered" };
	}

	private async startReceipt(
		conv: Conversation,
		session: TurnCapableSession,
		input: string | TurnInput,
		opts?: TurnDeliverOptions,
	): Promise<TurnDeliveryReceipt> {
		opts?.onBeforeStart?.();
		let settle: (receipt: TurnDeliveryReceipt) => void = () => {};
		const receipt = new Promise<TurnDeliveryReceipt>((resolve) => {
			settle = resolve;
		});
		let decided = false;
		const decide = (next: TurnDeliveryReceipt): void => {
			if (decided) return;
			decided = true;
			settle(next);
		};
		void this.start(conv, session, input, {
			onDisposition: () => decide({ state: "started" }),
		}).then(
			() => decide({ state: "started" }),
			(error: unknown) => {
				if (decided) {
					console.error("[core] turn delivered by deliver() failed:", error);
					return;
				}
				if (error instanceof TurnGatedError || isCompactionRejection(error))
					decide(this.parkReceipt(conv, input, opts));
				else decide({ state: "missed", error: messageOf(error) });
			},
		);
		return receipt;
	}

	private parkReceipt(conv: Conversation, input: string | TurnInput, opts?: TurnDeliverOptions): TurnDeliveryReceipt {
		const parked = opts?.park?.(conv.id, input, opts?.deliveryPolicy ?? "notice") ?? false;
		if (parked) return { state: "queued" };
		return { state: "missed", error: `conversation ${conv.id} is compacting and no queue accepted the input` };
	}

	async startCustom(conv: Conversation, deliver: () => Promise<void>): Promise<TurnOutcome> {
		this.assertAcceptsTurns(conv);
		this.assertGateOpen(conv);
		if (conv.phase !== "idle") throw new TurnRejectedError(conv.id, `a turn is already running in phase ${conv.phase}`);

		const at = this.deps.clock.now();
		conv.beginTurn(at);
		this.setStreaming(conv.id, true, at);
		let outcome: TurnOutcome = "failed";
		let failure: unknown;
		let finalOutcome: TurnOutcome | undefined;
		try {
			await deliver();
			outcome = "done";
		} catch (error) {
			failure = error;
			throw error;
		} finally {
			finalOutcome = this.settle(conv, undefined, outcome, failure);
		}
		return finalOutcome ?? outcome;
	}

	private finalOutcomeOf(
		conversationId: string,
		session: TurnCapableSession | undefined,
		outcome: TurnOutcome,
		error?: unknown,
	): { outcome: TurnOutcome; error?: unknown } {
		if (outcome !== "done") return error === undefined ? { outcome } : { outcome, error };
		if (this.abortedRuns.has(conversationId)) return { outcome: "aborted" };
		const messages = session?.messages;
		if (!messages) return { outcome: "done" };
		const failure = lastAssistantError(messages as readonly TurnAgentMessage[]);
		return failure === undefined ? { outcome: "done" } : { outcome: "failed", error: failure };
	}

	private release(conv: Conversation): void {
		const at = this.deps.clock.now();
		this.activeTools.delete(conv.id);
		this.abortedRuns.delete(conv.id);
		if (conv.phase === "running") conv.endTurn(at);
		this.setStreaming(conv.id, false, at);
	}

	private settle(
		conv: Conversation,
		session: TurnCapableSession | undefined,
		outcome: TurnOutcome,
		error?: unknown,
	): TurnOutcome {
		const at = this.deps.clock.now();
		this.activeTools.delete(conv.id);
		const { outcome: final, error: finalError } = this.finalOutcomeOf(conv.id, session, outcome, error);

		this.abortedRuns.delete(conv.id);

		if (conv.phase === "running") conv.endTurn(at);
		this.setStreaming(conv.id, false, at);
		this.deps.events?.onTurnSettled?.(conv.id, final, at, finalError);
		return final;
	}

	private setStreaming(conversationId: ConversationId, streaming: boolean, at: number): void {
		if (streaming) {
			this.abortedRuns.delete(conversationId);
			this.streaming.add(conversationId);
		} else {
			this.streaming.delete(conversationId);
			const waiters = this.idleWaiters.get(conversationId);
			if (waiters) {
				this.idleWaiters.delete(conversationId);
				for (const resolve of waiters) resolve();
			}
		}
		this.deps.events?.onStreamingChanged?.(conversationId, streaming, at);
	}

	private assertAcceptsTurns(conv: Conversation): void {
		if (!conv.acceptsTurns) throw new TurnRejectedError(conv.id, `phase ${conv.phase} no longer accepts turns`);
	}

	private assertGateOpen(conv: Conversation): void {
		if (turnGateOf(conv) === "compacting") throw new TurnGatedError(conv.id, conv.compaction?.reason ?? "manual");
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
