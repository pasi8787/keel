import type { AgentSubagentInfo, AgentSubagentSink } from "../driver-base.js";
import type { AcpConnection } from "./connection.js";

export type AcpSessionSlotState = "closed" | "opening" | "idle" | "prompting";

export type AcpSessionOrigin = "none" | "fresh" | "replayed" | "reused";

export type AcpSessionReleaseReason =
	"abort" | "dispose" | "connection-lost" | "idle-reap" | "replay-end" | "superseded";

export const ACP_SUBAGENT_STALE_MS = 15 * 60_000;
export const ACP_DEFAULT_MAX_IDLE_SLOTS = 16;

/**
 * 全局 ACP 空闲槽位 LRU 追踪器（#1180 P1）：超过上限时淘汰最久未使用的空闲槽位，避免常驻子进程无限增长。
 */
export class AcpSlotLruTracker {
	private readonly touchedAt = new Map<string, number>();

	constructor(readonly maxIdleSlots = ACP_DEFAULT_MAX_IDLE_SLOTS) {}

	touch(slotKey: string, now = Date.now()): void {
		this.touchedAt.delete(slotKey);
		this.touchedAt.set(slotKey, now);
	}

	remove(slotKey: string): void {
		this.touchedAt.delete(slotKey);
	}

	pickEvictable(isIdle: (slotKey: string) => boolean): string[] {
		if (this.maxIdleSlots <= 0) return [];
		const idleKeys = Array.from(this.touchedAt.keys()).filter(isIdle);
		const overflow = idleKeys.length - this.maxIdleSlots;
		return overflow > 0 ? idleKeys.slice(0, overflow) : [];
	}
}

export function isLiveAcpSubagent(
	info: AgentSubagentInfo,
	lastSeenAt: number,
	now = Date.now(),
	staleAfterMs = ACP_SUBAGENT_STALE_MS,
): boolean {
	if (info.replaying) return false;
	const state = info.state?.state;
	if (state && state !== "running" && state !== "requires_action") return false;
	return now - lastSeenAt < staleAfterMs;
}

export class AcpSessionSlot {
	state: AcpSessionSlotState = "closed";
	origin: AcpSessionOrigin = "none";

	connection: AcpConnection | null = null;

	sessionId = "";

	readonly subagentSinks = new Map<string, AgentSubagentSink>();

	readonly subagentInfo = new Map<string, AgentSubagentInfo>();

	readonly subagentSeenAt = new Map<string, number>();

	readonly subagentCancel = new Set<string>();

	lastReleaseReason: AcpSessionReleaseReason | null = null;

	private closing: Promise<void> | null = null;

	private sealed: { promise: Promise<void>; resolve: () => void } | null = null;

	seal(): void {
		if (this.state === "closed" || this.sealed) return;
		let resolve!: () => void;
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		this.sealed = { promise, resolve };
	}

	closeBarrier(): Promise<void> | null {
		return this.sealed?.promise ?? this.closing;
	}

	beginOpen(origin: AcpSessionOrigin): void {
		if (this.state !== "closed") {
			throw new Error(`ACP session slot is not closed (state=${this.state})`);
		}
		this.connection = null;
		this.sessionId = "";
		this.clearChildren();
		this.origin = origin;
		this.lastReleaseReason = null;
		this.state = "opening";
	}

	attachConnection(connection: AcpConnection): void {
		if (this.state !== "opening" || this.connection) {
			throw new Error(`ACP session slot cannot attach a connection (state=${this.state})`);
		}
		this.connection = connection;
	}

	opened(sessionId: string): void {
		if (this.state !== "opening") return;
		this.sessionId = sessionId;
		this.state = "idle";
	}

	beginPrompt(): void {
		if (this.state !== "idle") {
			throw new Error(`ACP session slot cannot start a prompt (state=${this.state})`);
		}
		this.state = "prompting";
	}

	endPrompt(): void {
		if (this.state === "prompting") this.state = "idle";
	}

	noteChild(sessionId: string, info: AgentSubagentInfo, now = Date.now()): void {
		this.subagentInfo.set(sessionId, info);
		this.subagentSeenAt.set(sessionId, now);
		if (info.capabilities?.cancel) this.subagentCancel.add(sessionId);
		else this.subagentCancel.delete(sessionId);
	}

	liveChildSessions(now = Date.now(), staleAfterMs = ACP_SUBAGENT_STALE_MS): string[] {
		const live: string[] = [];
		for (const [sessionId, info] of this.subagentInfo) {
			if (isLiveAcpSubagent(info, this.subagentSeenAt.get(sessionId) ?? Number.NEGATIVE_INFINITY, now, staleAfterMs)) {
				live.push(sessionId);
			}
		}
		return live;
	}

	staleChildSessions(now = Date.now(), staleAfterMs = ACP_SUBAGENT_STALE_MS): string[] {
		const stale: string[] = [];
		for (const [sessionId, info] of this.subagentInfo) {
			if (info.replaying) continue;
			const state = info.state?.state;
			if (state && state !== "running" && state !== "requires_action") continue;
			const seenAt = this.subagentSeenAt.get(sessionId) ?? Number.NEGATIVE_INFINITY;
			if (now - seenAt >= staleAfterMs) stale.push(sessionId);
		}
		return stale;
	}

	clearChildren(): void {
		this.subagentSinks.clear();
		this.subagentInfo.clear();
		this.subagentSeenAt.clear();
		this.subagentCancel.clear();
	}

	release(reason: AcpSessionReleaseReason, close: () => Promise<void>): Promise<void> {
		if (this.state === "closed" && !this.closing) return Promise.resolve();
		this.lastReleaseReason = reason;
		if (this.closing) return this.closing;
		this.closing = (async () => {
			try {
				await close();
			} finally {
				this.connection = null;
				this.sessionId = "";
				this.clearChildren();
				this.origin = "none";
				this.state = "closed";
				this.closing = null;
				const sealed = this.sealed;
				this.sealed = null;
				sealed?.resolve();
			}
		})();
		return this.closing;
	}
}
