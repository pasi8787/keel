import { useSyncExternalStore } from "react";

/**
 * 首字延迟（TTFT）采样单源。
 *
 * 服务端只把 assistant 消息的总耗时（`durationMs`）落到协议里，首个 token 到达时间仅在流式过程中
 * 可见，所以在这里按 conversationId + messageId 记一份客户端实测：分析面板据此给出「提问 → 首个 token」。
 * 没有采样的历史对话退回「提问 → 模型步骤起点」的估算值（面板上标 ≈）。
 */
const STORAGE_KEY = "pi-web-ui:turn-latency:v1";
const MAX_CONVERSATIONS = 8;
const MAX_SAMPLES = 400;
const PERSIST_DELAY_MS = 800;

type LatencyMap = Record<string, number>;

const EMPTY: LatencyMap = {};
const store = new Map<string, LatencyMap>();
const listeners = new Set<() => void>();
let loaded = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function isLatencyMap(value: unknown): value is LatencyMap {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	for (const entry of Object.values(value as Record<string, unknown>)) {
		if (typeof entry !== "number" || !Number.isFinite(entry) || entry <= 0) return false;
	}
	return true;
}

function load(): void {
	if (loaded) return;
	loaded = true;
	try {
		const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
		if (!raw) return;
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") return;
		for (const [conversationId, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (!conversationId || !isLatencyMap(value)) continue;
			store.set(conversationId, value);
		}
	} catch {}
}

function prune(): void {
	if (store.size > MAX_CONVERSATIONS) {
		const ranked = [...store.entries()]
			.map(([conversationId, map]) => ({
				conversationId,
				at: Math.max(0, ...Object.values(map)),
			}))
			.sort((a, b) => b.at - a.at);
		for (const { conversationId } of ranked.slice(MAX_CONVERSATIONS)) store.delete(conversationId);
	}
}

function persist(): void {
	if (persistTimer !== null) return;
	persistTimer = setTimeout(() => {
		persistTimer = null;
		prune();
		try {
			globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(store)));
		} catch {}
	}, PERSIST_DELAY_MS);
}

function notify(): void {
	// eslint-disable-next-line unicorn/no-useless-spread -- 订阅者可能在回调里退订，先取副本再遍历
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {}
	}
}

/** 记录某条 assistant 消息首个 token 到达的绝对时间（epoch ms）。重复记录同一 messageId 时忽略。 */
export function recordFirstToken(input: { conversationId: string; messageId: string; at?: number }): void {
	const { conversationId, messageId } = input;
	if (!conversationId || !messageId) return;
	const at = input.at ?? Date.now();
	if (!Number.isFinite(at) || at <= 0) return;
	load();
	const prev = store.get(conversationId);
	if (prev && prev[messageId] !== undefined) return;
	const next: LatencyMap = { ...(prev ?? EMPTY), [messageId]: Math.round(at) };
	const keys = Object.keys(next);
	if (keys.length > MAX_SAMPLES) {
		const ordered = keys.sort((a, b) => (next[a] ?? 0) - (next[b] ?? 0));
		for (const key of ordered.slice(0, keys.length - MAX_SAMPLES)) delete next[key];
	}
	store.set(conversationId, next);
	persist();
	notify();
}

export interface StreamedBlockLike {
	type: string;
	text?: unknown;
	thinking?: unknown;
}

/** 该条流式消息是否已经吐出过内容（首个 token 的判定口径）。 */
export function hasStreamedToken(content: readonly StreamedBlockLike[] | undefined): boolean {
	if (!Array.isArray(content)) return false;
	for (const block of content) {
		if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) return true;
		if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0) return true;
	}
	return false;
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function readFirstTokenAt(conversationId: string): LatencyMap {
	load();
	return store.get(conversationId) ?? EMPTY;
}

export function useFirstTokenAt(conversationId: string): LatencyMap {
	return useSyncExternalStore(
		subscribe,
		() => readFirstTokenAt(conversationId),
		() => EMPTY,
	);
}

export function resetFirstTokenHistory(): void {
	if (persistTimer !== null) {
		clearTimeout(persistTimer);
		persistTimer = null;
	}
	store.clear();
	loaded = false;
}
