import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "../kernel/conversation/index.js";
import * as sidecar from "../../../compaction-state.js";
import {
	compactionTookExternalInput,
	createCompactionMarkerQueue,
	interruptedCompactionNotice,
	noteCompactionExternalInput,
	shouldResumeAfterCompaction,
	takeCompactionExternalInput,
	subscribeSessionCompactionAndRetry,
} from "./session-compaction.js";

const dirs: string[] = [];

function tempSession(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-compaction-sub-"));
	dirs.push(dir);
	const file = join(dir, "session_2026-01-01T00-00-00_11111111-2222-3333-4444-555555555555.jsonl");
	writeFileSync(file, "");
	return file;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeConv(): Conversation {
	return new Conversation({
		clientId: "browser-1",
		id: "11111111-2222-3333-4444-555555555555",
		kind: "user",
		cwd: "/w",
		createdAt: Date.now(),
	});
}

function subscribe(conv: Conversation, sessionFile: string, marker: any) {
	let emit: ((event: unknown) => void) | undefined;
	const drainParkedPrompts = vi.fn();
	subscribeSessionCompactionAndRetry({
		session: {
			subscribe: (fn: (event: unknown) => void) => {
				emit = fn;
				return () => {};
			},
		},
		conv,
		sessionFile,
		compactionMarker: marker,
		trackToolEvent: vi.fn(),
		requestPublish: vi.fn(),
		requestOwnerPublish: vi.fn(),
		drainParkedPrompts,
	});
	return { emit: (event: unknown) => emit!(event), drainParkedPrompts };
}

const realMarker = {
	mark: (file: string, state: { reason: string; startedAt: number }) => {
		sidecar.markSync(file, state);
	},
	finish: (file: string) => {
		sidecar.finish(file);
	},
	consume: (file: string) => sidecar.consumeInterrupted(file),
};

describe("压缩标记与事件次序（#1273）", () => {
	it("压缩正常结束（start 后立刻 end）：磁盘不留标记，重开不再误报中断", () => {
		const file = tempSession();
		const conv = makeConv();
		const { emit } = subscribe(conv, file, realMarker);

		emit({ type: "compaction_start", reason: "manual" });
		expect(existsSync(`${file}.compaction-state.json`)).toBe(true);
		emit({ type: "compaction_end", reason: "manual", result: { summary: "ok" } });

		expect(conv.compaction).toBeNull();
		expect(existsSync(`${file}.compaction-state.json`)).toBe(false);
		expect(interruptedCompactionNotice(realMarker, file)).toBeNull();
	});

	it("真中断（只有 start）仍然保留标记并可提示", () => {
		const file = tempSession();
		const conv = makeConv();
		const { emit } = subscribe(conv, file, realMarker);

		emit({ type: "compaction_start", reason: "auto" });
		expect(existsSync(`${file}.compaction-state.json`)).toBe(true);
		expect(interruptedCompactionNotice(realMarker, file)).toMatchObject({ level: "warning" });
		// 消费即清：同一次中断不会反复提示
		expect(interruptedCompactionNotice(realMarker, file)).toBeNull();
	});

	it("异步写入的标记实现也按事件次序执行：先写完 A 轮，再删，再写 B 轮", async () => {
		const conv = makeConv();
		const calls: string[] = [];
		const pending: Array<() => void> = [];
		const marker = {
			mark: (_file: string, state: { reason: string }) => {
				calls.push(`mark:${state.reason}`);
				return new Promise<void>((resolve) => {
					pending.push(resolve);
				});
			},
			finish: () => {
				calls.push("finish");
			},
		};
		const { emit } = subscribe(conv, tempSession(), marker);

		emit({ type: "compaction_start", reason: "a" });
		expect(calls).toEqual(["mark:a"]);
		// A 轮结束：清理排在 A 轮的写入之后，不会抢在写入前跑掉
		emit({ type: "compaction_end", reason: "a" });
		expect(calls).toEqual(["mark:a"]);

		pending.shift()?.();
		await flushTasks();
		expect(calls).toEqual(["mark:a", "finish"]);

		// A 轮的清理已经落地，B 轮才开始写：B 轮的标记不会被 A 轮清掉
		emit({ type: "compaction_start", reason: "b" });
		expect(calls).toEqual(["mark:a", "finish", "mark:b"]);
		emit({ type: "compaction_end", reason: "b" });
		pending.shift()?.();
		await flushTasks();
		expect(calls).toEqual(["mark:a", "finish", "mark:b", "finish"]);
	});

	it("同步实现走直通路径：调用即刻落盘，不进微任务队列", () => {
		const seen: string[] = [];
		const enqueue = createCompactionMarkerQueue();
		enqueue(() => {
			seen.push("first");
		});
		enqueue(() => {
			seen.push("second");
		});
		expect(seen).toEqual(["first", "second"]);
	});

	it("异步实现排队执行，且一个操作抛错不会卡死后面的操作", async () => {
		const seen: string[] = [];
		const enqueue = createCompactionMarkerQueue();
		enqueue(async () => {
			seen.push("a");
		});
		enqueue(() => {
			throw new Error("boom");
		});
		enqueue(() => {
			seen.push("c");
		});
		await flushTasks();
		expect(seen).toEqual(["a", "c"]);
	});
});

/** 让排队链上的微任务全部跑完（链上有多次 `.then` 接力，数 tick 太脆）。 */
function flushTasks(): Promise<void> {
	return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe("压缩期间收到外部输入的记录（#1272）", () => {
	it("开始新一轮压缩时清掉上一轮的记录；收到输入后读出并清空", () => {
		const conv = makeConv();
		noteCompactionExternalInput(conv);
		expect(compactionTookExternalInput(conv)).toBe(true);
		expect(takeCompactionExternalInput(conv)).toBe(true);
		expect(takeCompactionExternalInput(conv)).toBe(false);

		noteCompactionExternalInput(conv);
		// 新一轮压缩开始 → 上一轮的记录作废
		applyStart(conv);
		expect(compactionTookExternalInput(conv)).toBe(false);
	});

	it("compaction_end 后仍能读出本轮记录（收尾判定要用）", () => {
		const conv = makeConv();
		const { emit } = subscribe(conv, tempSession(), realMarker);
		emit({ type: "compaction_start", reason: "manual" });
		noteCompactionExternalInput(conv);
		emit({ type: "compaction_end", reason: "manual" });
		expect(takeCompactionExternalInput(conv)).toBe(true);
	});
});

function applyStart(conv: Conversation): void {
	const { emit } = subscribe(conv, tempSession(), realMarker);
	emit({ type: "compaction_start", reason: "manual" });
}

describe("压缩收尾后是否自动续接（#1272）", () => {
	const base = { compacted: true, resume: true, drained: false, tookInput: false };

	it("没有新输入时保留正常续接", () => {
		expect(shouldResumeAfterCompaction(base)).toBe(true);
	});

	it("压缩期间收到过外部输入（即使那一轮已经跑完）→ 不再续接", () => {
		expect(shouldResumeAfterCompaction({ ...base, tookInput: true })).toBe(false);
	});

	it("排空出新输入 / 压缩没成功 / 没要求续接 → 都不续接", () => {
		expect(shouldResumeAfterCompaction({ ...base, drained: true })).toBe(false);
		expect(shouldResumeAfterCompaction({ ...base, compacted: false })).toBe(false);
		expect(shouldResumeAfterCompaction({ ...base, resume: false })).toBe(false);
	});
});
