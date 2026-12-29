import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatFromScheduler, wakeConversation } from "./engine-coordination.js";

const dirs: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-coord-"));
	dirs.push(dir);
	return dir;
}

function tempTranscript(dir: string, name: string): string {
	const file = join(dir, name);
	writeFileSync(file, "");
	return file;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const UUID = "11111111-2222-3333-4444-555555555555";

function fakeRuntime(convs: any[]) {
	const byId = new Map<string, any>(convs.map((c) => [c.id, c]));
	return {
		registry: {
			get: (id: string) => byId.get(id),
			list: () => [...byId.values()],
			bySessionFile: (file: string) => convs.find((c) => c.meta.sessionFile === file),
			activeConv: () => convs[convs.length - 1],
			activate: vi.fn(),
			add: (conv: any) => conv,
		},
		deliverNoteWhenIdle: vi.fn(async () => ({ ok: true, state: "started" })),
		deliverNote: vi.fn(async () => ({ ok: true, state: "started" })),
		openBackgroundConversation: vi.fn((init: any) => ({ id: init.id ?? "opened", meta: { ...init } })),
		historyRootFor: () => undefined,
		options: { persistSessionTitle: vi.fn() },
	} as any;
}

function wakeDeps(runtimes: Map<string, any>, extra?: { ownsSessionFile?: (file: string) => boolean }) {
	const attach = vi.fn(async () => ({}) as any);
	return {
		deps: {
			isQuiesced: () => false,
			attach,
			runtimes,
			sockets: new Map<string, Set<any>>(),
			...extra,
		},
		attach,
	};
}

describe("wakeConversation 旧转录地址寻址（#1271）", () => {
	it("旧路径失效但同项目 UUID 唯一：投递给活持有者，回执带当前地址供回填", async () => {
		const dir = tempDir();
		const current = tempTranscript(dir, `session_2026-01-01T00-00-00_${UUID}.jsonl`);
		const stale = join(dir, `session_2025-12-31T00-00-00_${UUID}.jsonl`);
		const live = fakeRuntime([{ id: UUID, meta: { sessionFile: current, cwd: dir } }]);
		const runtimes = new Map<string, any>([["browser-1", live]]);
		const { deps, attach } = wakeDeps(runtimes);

		const receipt = await wakeConversation(deps as any, UUID, "起来干活", {
			sessionFile: stale,
			cwd: dir,
			taskId: "t-1",
		});

		expect(receipt).toMatchObject({ ok: true, conversationId: UUID, sessionFile: current });
		expect(live.deliverNoteWhenIdle).toHaveBeenCalledWith(UUID, "起来干活");
		// 没有另开客户端去抢同一个转录文件（那会撞 SessionHeldError）
		expect(attach).not.toHaveBeenCalled();
	});

	it("同 UUID 但在别的项目：不认，按旧路径不存在如实失败", async () => {
		const dir = tempDir();
		const other = tempDir();
		const current = tempTranscript(other, `session_2026-01-01T00-00-00_${UUID}.jsonl`);
		const stale = join(dir, `session_2025-12-31T00-00-00_${UUID}.jsonl`);
		const live = fakeRuntime([{ id: UUID, meta: { sessionFile: current, cwd: other } }]);
		const { deps } = wakeDeps(new Map<string, any>([["browser-1", live]]));

		const receipt = await wakeConversation(deps as any, UUID, "起来干活", {
			sessionFile: stale,
			cwd: dir,
			taskId: "t-1",
		});

		expect(receipt.ok).toBe(false);
		expect(receipt.error).toMatch(/转录文件不存在/);
		expect(live.deliverNoteWhenIdle).not.toHaveBeenCalled();
	});

	it("两个运行中客户端都有同一 UUID：拒绝猜测（防串台）", async () => {
		const dir = tempDir();
		const a = tempTranscript(dir, `session_a_${UUID}.jsonl`);
		const b = tempTranscript(dir, `session_b_${UUID}.jsonl`);
		const stale = join(dir, `session_old_${UUID}.jsonl`);
		const runtimes = new Map<string, any>([
			["browser-1", fakeRuntime([{ id: UUID, meta: { sessionFile: a, cwd: dir } }])],
			["browser-2", fakeRuntime([{ id: UUID, meta: { sessionFile: b, cwd: dir } }])],
		]);
		const { deps } = wakeDeps(runtimes);

		const receipt = await wakeConversation(deps as any, UUID, "起来干活", {
			sessionFile: stale,
			cwd: dir,
			taskId: "t-1",
		});

		expect(receipt.ok).toBe(false);
		expect(receipt.error).toMatch(/无法唯一确认/);
	});

	it("记录的文件 UUID 与对话 id 不一致：拒绝猜，不把别的会话当原会话", async () => {
		const dir = tempDir();
		const current = tempTranscript(dir, `session_2026-01-01T00-00-00_${UUID}.jsonl`);
		const stale = join(dir, "session_2025-12-31T00-00-00_99999999-8888-7777-6666-555555555555.jsonl");
		const live = fakeRuntime([{ id: UUID, meta: { sessionFile: current, cwd: dir } }]);
		const { deps } = wakeDeps(new Map<string, any>([["browser-1", live]]));

		const receipt = await wakeConversation(deps as any, UUID, "起来干活", {
			sessionFile: stale,
			cwd: dir,
			taskId: "t-1",
		});

		expect(receipt.ok).toBe(false);
		expect(receipt.error).toMatch(/转录地址与对话 id 不一致/);
		expect(live.deliverNoteWhenIdle).not.toHaveBeenCalled();
	});

	it("转录不属于本引擎时拒投", async () => {
		const dir = tempDir();
		const stale = join(dir, `session_old_${UUID}.jsonl`);
		const live = fakeRuntime([{ id: UUID, meta: { sessionFile: stale, cwd: dir } }]);
		const { deps } = wakeDeps(new Map<string, any>([["browser-1", live]]), {
			ownsSessionFile: () => false,
		});

		const receipt = await wakeConversation(deps as any, UUID, "起来干活", {
			sessionFile: stale,
			cwd: dir,
			taskId: "t-1",
		});

		expect(receipt).toMatchObject({ ok: false });
		expect(receipt.error).toMatch(/不属于本引擎/);
	});
});

describe("chatFromScheduler 起轮失败要如实报错（#1270）", () => {
	function schedulerDeps(verdict: unknown) {
		const dir = tempDir();
		const conv = { id: UUID, meta: { sessionFile: join(dir, `s_${UUID}.jsonl`), cwd: dir }, rename: vi.fn() };
		const runtime = fakeRuntime([conv]);
		runtime.registry.get = (id: string) => (id === conv.id ? conv : undefined);
		const runtimes = new Map<string, any>();
		const cs = {
			cwd: dir,
			setCwd: vi.fn(async () => {}),
			setModel: vi.fn(async () => {}),
			setThinking: vi.fn(),
			newChat: vi.fn(async () => {}),
			prompt: vi.fn(async () => verdict),
			abort: vi.fn(async () => {}),
		};
		const deps = {
			isQuiesced: () => false,
			attach: vi.fn(async (clientId: string) => {
				runtimes.set(clientId, runtime);
				return cs as any;
			}),
			runtimes,
		};
		const task = { id: "t-1", name: "任务", cwd: dir, prompt: "干活", conversationId: UUID };
		return { deps, task, cs, dir };
	}

	it("提交面报「这一轮没进去」时，调度结果必须是失败", async () => {
		const h = schedulerDeps({ ok: false, error: "SessionHeldError: session file is already held" });
		const result = await chatFromScheduler(h.deps as any, h.task as any);
		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/already held/);
		expect(h.cs.prompt).toHaveBeenCalledTimes(1);
	});

	it("正常起轮（无结论 / ok:true）仍报成功", async () => {
		const a = schedulerDeps(undefined);
		await expect(chatFromScheduler(a.deps as any, a.task as any)).resolves.toMatchObject({ ok: true });
		const b = schedulerDeps({ ok: true });
		await expect(chatFromScheduler(b.deps as any, b.task as any)).resolves.toMatchObject({ ok: true });
	});
});
