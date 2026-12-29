import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { resetHealthyTranscriptCacheForTest } from "./compaction-markers.js";
import { resetHealthyDanglingCacheForTest } from "./dangling-tools.js";
import { TranscriptHealthStore, resetTranscriptHealthStoreForTest } from "./transcript-health-store.js";
import { normalizePathKey } from "./projects-schema.js";
import { prepareTranscriptForOpen } from "./transcript-prepare.js";

const header = JSON.stringify({ type: "session", id: "sess-1", cwd: "/tmp" });

function msg(id: string, parentId: string | null): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: [{ type: "text", text: `text ${id}` }] },
	});
}

/** 模拟进程重启：内存缓存与磁盘索引的内存实例都丢掉，磁盘文件留着。 */
function simulateRestart(): void {
	resetHealthyTranscriptCacheForTest();
	resetHealthyDanglingCacheForTest();
	resetTranscriptHealthStoreForTest();
}

describe("TranscriptHealthStore", () => {
	let dir: string;
	let seq = 0;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "health-store-"));
	});
	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	afterEach(() => {
		simulateRestart();
	});

	const fileOf = (lines: string[]): string => {
		const file = join(dir, `f${seq++}.jsonl`);
		writeFileSync(file, `${lines.join("\n")}\n`);
		return file;
	};
	const sigOf = (file: string): string => {
		const st = statSync(file);
		return `${st.mtimeMs}:${st.size}`;
	};

	it("没有 dataDir 时不落盘", () => {
		expect(TranscriptHealthStore.open(undefined)).toBeUndefined();
		expect(TranscriptHealthStore.open("   ")).toBeUndefined();
	});

	it("记住的签名跨实例可命中，签名变了不命中", async () => {
		const file = fileOf([header, msg("u0", null)]);
		const store = TranscriptHealthStore.open(dir)!;
		expect(await store.lookup(file, sigOf(file))).toBe(false);
		store.remember(file, sigOf(file));
		await store.flush();

		simulateRestart();
		const reloaded = TranscriptHealthStore.open(dir)!;
		expect(await reloaded.lookup(file, sigOf(file))).toBe(true);
		expect(await reloaded.lookup(file, "1:2")).toBe(false);
		expect(await reloaded.lookup(join(dir, "other.jsonl"), sigOf(file))).toBe(false);
	});

	it("最后一条记录被摘掉后，磁盘上的索引也不再留旧签名", async () => {
		const file = fileOf([header, msg("u0", null)]);
		const store = TranscriptHealthStore.open(dir)!;
		store.remember(file, sigOf(file));
		await store.flush();
		const path = join(dir, "cache", "transcript-health.json");
		expect(JSON.parse(readFileSync(path, "utf8")).records).toHaveProperty(normalizePathKey(file));

		store.forget(file);
		await store.flush();
		expect(JSON.parse(readFileSync(path, "utf8")).records).not.toHaveProperty(normalizePathKey(file));
		simulateRestart();
		const reloaded = TranscriptHealthStore.open(dir)!;
		expect(await reloaded.lookup(file, sigOf(file))).toBe(false);
	});

	it("记录超过上限时只留最近的，落盘体积不失控", async () => {
		const store = TranscriptHealthStore.open(dir)!;
		const file = fileOf([header, msg("u0", null)]);
		for (let i = 0; i < 4100; i++) store.remember(join(dir, `bulk-${i}.jsonl`), `${i}:1`);
		store.remember(file, sigOf(file));
		await store.flush();
		simulateRestart();
		const reloaded = TranscriptHealthStore.open(dir)!;
		expect(await reloaded.lookup(join(dir, "bulk-0.jsonl"), "0:1")).toBe(false);
		expect(await reloaded.lookup(join(dir, "bulk-4099.jsonl"), "4099:1")).toBe(true);
		expect(await reloaded.lookup(file, sigOf(file))).toBe(true);
	});

	it("索引文件坏掉时当空表，不抛", async () => {
		const store = TranscriptHealthStore.open(dir)!;
		await store.flush();
		const file = join(dir, "cache", "transcript-health.json");
		writeFileSync(file, "{ not json");
		simulateRestart();
		const reloaded = TranscriptHealthStore.open(dir)!;
		await expect(reloaded.lookup(fileOf([header, msg("u0", null)]), "1:1")).resolves.toBe(false);
	});

	it("版本号不符时当空表", async () => {
		const file = fileOf([header, msg("u0", null)]);
		const store = TranscriptHealthStore.open(dir)!;
		store.remember(file, sigOf(file));
		await store.flush();
		const path = join(dir, "cache", "transcript-health.json");
		const body = JSON.parse(readFileSync(path, "utf8"));
		body.v = 999;
		writeFileSync(path, JSON.stringify(body));
		simulateRestart();
		const reloaded = TranscriptHealthStore.open(dir)!;
		expect(await reloaded.lookup(file, sigOf(file))).toBe(false);
	});
});

describe("prepareTranscriptForOpen 的健康签名落盘", () => {
	let dir: string;
	let seq = 0;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "health-open-"));
	});
	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	afterEach(() => {
		simulateRestart();
	});

	const fileOf = (lines: string[]): string => {
		const file = join(dir, `f${seq++}.jsonl`);
		writeFileSync(file, `${lines.join("\n")}\n`);
		return file;
	};

	it("干净的转录：第一次扫全文件，重启后直接命中", async () => {
		const file = fileOf([header, msg("u0", null), msg("a0", "u0")]);
		const first = await prepareTranscriptForOpen(file, "generic", dir);
		expect(first).toMatchObject({ healed: 0, read: true });
		await TranscriptHealthStore.open(dir)!.flush();

		simulateRestart();
		const second = await prepareTranscriptForOpen(file, "generic", dir);
		expect(second).toMatchObject({ healed: 0, read: false, path: "fast" });
	});

	it("文件被改写后签名失效，重新读盘而不是沿用旧结论", async () => {
		const file = fileOf([header, msg("u0", null)]);
		await prepareTranscriptForOpen(file, "generic", dir);
		await TranscriptHealthStore.open(dir)!.flush();

		writeFileSync(file, `${[header, msg("u0", null), msg("a0", "u0")].join("\n")}\n`);
		simulateRestart();
		const again = await prepareTranscriptForOpen(file, "generic", dir);
		expect(again.read).toBe(true);
	});

	it("待修标记不会被旧签名放行", async () => {
		const file = fileOf([header, msg("u0", null)]);
		await prepareTranscriptForOpen(file, "generic", dir);
		await TranscriptHealthStore.open(dir)!.flush();

		const pending = JSON.stringify({
			type: "custom",
			id: "pi-web-ui-compaction-pending-9",
			parentId: "u0",
			customType: "pi-web-ui/compaction-pending",
		});
		writeFileSync(file, `${[header, msg("u0", null), pending].join("\n")}\n`);
		simulateRestart();
		const again = await prepareTranscriptForOpen(file, "generic", dir);
		expect(again.repair?.removedPending).toBe(1);
	});

	it("不存在的文件返回空结果", async () => {
		await expect(prepareTranscriptForOpen(join(dir, "nope.jsonl"), "generic", dir)).resolves.toMatchObject({
			repair: null,
			healed: 0,
			read: false,
		});
	});
});
