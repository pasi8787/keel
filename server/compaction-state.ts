import { readFileSync, rmSync } from "node:fs";
import { writeJsonAtomicSync } from "./atomic-file.js";

export interface CompactionState {
	reason: string;
	startedAt: number;
}

type SessionFile = string | null | undefined;

function sidecar(file: SessionFile): string | undefined {
	return file ? `${file}.compaction-state.json` : undefined;
}

function isState(value: unknown): value is CompactionState {
	if (typeof value !== "object" || value === null) return false;
	const state = value as Partial<CompactionState>;
	return (
		typeof state.reason === "string" &&
		state.reason.length > 0 &&
		typeof state.startedAt === "number" &&
		Number.isFinite(state.startedAt) &&
		state.startedAt >= 0
	);
}

/**
 * 写入「压缩进行中」标记（同步落盘）。
 *
 * 必须同步：`compaction_start` / `compaction_end` 可能是同一轮里紧挨着的两个事件（快速压缩），
 * 先跑完压缩再收尾。异步写 + 同步删的配对里，删除会先于写入落地（删的那个文件还不存在），
 * 之后旧写入才补上 —— 于是正常结束的压缩也在磁盘留下标记，重开会话误报「上次的压缩被中断」。
 * 同步写让「按事件次序落盘的写入/删除」成为单线程里的事实，不存在谁先完成的问题。
 */
export function markSync(file: SessionFile, state: CompactionState): boolean {
	const path = sidecar(file);
	if (!path) return false;
	if (!isState(state)) throw new Error("Invalid compaction state");
	writeJsonAtomicSync(path, {
		version: 1,
		reason: state.reason,
		startedAt: state.startedAt,
	});
	return true;
}

/** 等价于 `markSync`，保留 async 签名给旧调用方（函数体内没有 await，调用即落盘）。 */
export async function mark(file: SessionFile, state: CompactionState): Promise<boolean> {
	return markSync(file, state);
}

export function finish(file: SessionFile): boolean {
	const path = sidecar(file);
	if (!path) return false;
	try {
		rmSync(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

export function consumeInterrupted(file: SessionFile): CompactionState | undefined {
	const path = sidecar(file);
	if (!path) return undefined;
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const state: unknown = JSON.parse(raw);
	if (!isState(state) || (state as CompactionState & { version?: unknown }).version !== 1) {
		throw new Error(`Invalid compaction state: ${path}`);
	}
	if (!finish(file)) return undefined;
	return { reason: state.reason, startedAt: state.startedAt };
}
