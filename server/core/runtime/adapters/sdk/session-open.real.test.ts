import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { openTurnSession } from "./session-opener.js";
import { resetHealthyTranscriptCacheForTest } from "../../compaction-markers.js";
import { resetHealthyDanglingCacheForTest } from "../../dangling-tools.js";
import { TranscriptHealthStore, resetTranscriptHealthStoreForTest } from "../../transcript-health-store.js";
import { prepareTranscriptForOpen } from "../../transcript-prepare.js";

/** 模拟进程重启：内存缓存与磁盘索引的内存实例都丢掉，磁盘文件留着。 */
function simulateRestart(): void {
	resetHealthyTranscriptCacheForTest();
	resetHealthyDanglingCacheForTest();
	resetTranscriptHealthStoreForTest();
}

let root: string;
let cwd: string;
let sessionDir: string;
let agentDir: string;
let dataDir: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sdk-open-real-"));
	cwd = join(root, "work");
	sessionDir = join(root, "sessions");
	agentDir = join(root, "agent");
	dataDir = join(root, "data");
	for (const dir of [cwd, sessionDir, agentDir, dataDir]) mkdirSync(dir, { recursive: true });
	simulateRestart();
});

afterEach(() => {
	simulateRestart();
	rmSync(root, { recursive: true, force: true });
});

/** 用真 SessionManager 造一份真转录文件（不是手拼 JSON）。 */
function realTranscript(): string {
	const manager = SessionManager.create(cwd, sessionDir);
	manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "第一句" }],
		timestamp: Date.parse("2026-01-01T00:00:00.000Z"),
	});
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "第一句的回答" }],
		timestamp: Date.parse("2026-01-01T00:00:01.000Z"),
	} as never);
	return manager.getSessionFile()!;
}

function lastEntryId(file: string): string {
	const lines = readFileSync(file, "utf8").trim().split("\n");
	return (JSON.parse(lines[lines.length - 1]!) as { id: string }).id;
}

function open(file: string) {
	return openTurnSession({ cwd, agentDir, sessionFile: file, dataDir });
}

describe("打开转录（真 SessionManager）", () => {
	it("打开不改写已有记录，只在末尾补一条元数据；再开就完全不动文件", async () => {
		const file = realTranscript();
		const before = readFileSync(file, "utf8");
		const opened = await open(file);
		expect(opened.sessionFile).toBe(file);
		expect(opened.title).toBe("第一句");
		expect(opened.getEntries?.().length).toBe(3);
		opened.dispose();
		const afterFirst = readFileSync(file, "utf8");
		expect(afterFirst.startsWith(before)).toBe(true);

		const snapshot = readFileSync(file);
		const again = await open(file);
		again.dispose();
		expect(readFileSync(file).equals(snapshot)).toBe(true);
	});

	it("重启后重开命中磁盘健康索引，且不再重扫", async () => {
		const file = realTranscript();
		const first = await prepareTranscriptForOpen(file, "generic", dataDir);
		expect(first).toMatchObject({ healed: 0, read: true });
		await TranscriptHealthStore.open(dataDir)!.flush();
		simulateRestart();
		const second = await prepareTranscriptForOpen(file, "generic", dataDir);
		expect(second).toMatchObject({ healed: 0, read: false, path: "fast" });
		expect(existsSync(join(dataDir, "cache", "transcript-health.json"))).toBe(true);
	});

	it("文件被外部追加后重新校验，不吃旧签名", async () => {
		const file = realTranscript();
		await prepareTranscriptForOpen(file, "generic", dataDir);
		await prepareTranscriptForOpen(file, "generic", dataDir);
		const manager = SessionManager.open(file, sessionDir);
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "外部追加" }],
			timestamp: Date.parse("2026-01-01T00:01:00.000Z"),
		});
		simulateRestart();
		const again = await prepareTranscriptForOpen(file, "generic", dataDir);
		expect(again.read).toBe(true);
		const opened = await open(file);
		expect(opened.getEntries?.().length).toBeGreaterThanOrEqual(4);
		opened.dispose();
	});

	it("未收尾的 compaction 标记在打开时被修掉，并留下备份", async () => {
		const file = realTranscript();
		const pending = JSON.stringify({
			type: "custom",
			id: "pi-web-ui-compaction-pending-real-1",
			parentId: lastEntryId(file),
			customType: "pi-web-ui/compaction-pending",
		});
		appendFileSync(file, `${pending}\n`);
		const opened = await open(file);
		opened.dispose();
		const text = readFileSync(file, "utf8");
		expect(text).not.toContain("compaction-pending");
		expect(text).toContain("第一句的回答");
		expect(existsSync(`${file}.bak`)).toBe(true);
	});

	it("尾部悬空的工具调用被补上合成结果，原消息一条不丢", async () => {
		const file = realTranscript();
		const manager = SessionManager.open(file, sessionDir);
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { cmd: "ls" } }],
			timestamp: Date.parse("2026-01-01T00:00:02.000Z"),
		} as never);
		simulateRestart();
		const prepared = await prepareTranscriptForOpen(file, "restart", dataDir);
		expect(prepared.healed).toBe(1);
		const text = readFileSync(file, "utf8");
		expect(text).toContain("第一句");
		expect(text).toContain("第一句的回答");
		expect(text).toContain("call-1");
		expect(text.split("\n").filter((l) => l.trim()).length).toBeGreaterThanOrEqual(5);
		const opened = await open(file);
		expect(opened.getEntries?.().length).toBeGreaterThanOrEqual(5);
		opened.dispose();
	});

	it("最后一行被截断时仍能打开", async () => {
		const file = realTranscript();
		appendFileSync(file, '{"type":"message","id":"trunc-1","parentId":"x","message":{"role":"user"');
		simulateRestart();
		const opened = await open(file);
		expect(opened.title).toBe("第一句");
		opened.dispose();
	});

	it("转录不存在时拒绝打开（fail-closed）", async () => {
		await expect(open(join(sessionDir, "missing.jsonl"))).rejects.toThrow(/转录文件不存在/);
	});

	it("版本不认识的转录被拒绝，且原文件不被改写", async () => {
		const file = realTranscript();
		const lines = readFileSync(file, "utf8").split("\n");
		const header = JSON.parse(lines[0]!) as Record<string, unknown>;
		header.version = 99;
		lines[0] = JSON.stringify(header);
		writeFileSync(file, lines.join("\n"));
		const before = readFileSync(file);
		await expect(open(file)).rejects.toThrow(/格式版本/);
		expect(readFileSync(file).equals(before)).toBe(true);
	});

	it("同一个转录被并发打开两次都成功，文件不被写坏", async () => {
		const file = realTranscript();
		const before = readFileSync(file, "utf8");
		const [a, b] = await Promise.all([open(file), open(file)]);
		expect(a.sessionFile).toBe(file);
		expect(b.sessionFile).toBe(file);
		expect(a.getEntries?.().length).toBeGreaterThanOrEqual(3);
		expect(b.getEntries?.().length).toBeGreaterThanOrEqual(3);
		a.dispose();
		b.dispose();
		const after = readFileSync(file, "utf8");
		expect(after.startsWith(before)).toBe(true);
		// 并发打开不许把行写坏：每一行都还得是完整 JSON
		for (const line of after.split("\n").filter((l) => l.trim())) JSON.parse(line);
	});

	it("修复过的转录也会记住修复后的签名，重启后照样走缓存", async () => {
		const file = realTranscript();
		const pending = JSON.stringify({
			type: "custom",
			id: "pi-web-ui-compaction-pending-real-2",
			parentId: lastEntryId(file),
			customType: "pi-web-ui/compaction-pending",
		});
		appendFileSync(
			file,
			`${pending}
`,
		);
		const repaired = await prepareTranscriptForOpen(file, "generic", dataDir);
		expect(repaired.repair?.removedPending).toBe(1);
		// 刚重写过文件，下一次打开会重新校验一遍（保守：不把刚改过的文件直接当健康）
		const reverified = await prepareTranscriptForOpen(file, "generic", dataDir);
		expect(reverified).toMatchObject({ healed: 0, read: true, path: "fast" });
		await TranscriptHealthStore.open(dataDir)!.flush();
		simulateRestart();
		const afterRestart = await prepareTranscriptForOpen(file, "generic", dataDir);
		expect(afterRestart).toMatchObject({ healed: 0, read: false, path: "fast" });
		const opened = await open(file);
		expect(opened.getEntries?.().length).toBeGreaterThanOrEqual(3);
		opened.dispose();
	});

	it("没有 dataDir 的旧调用方照样能打开（不落盘也不报错）", async () => {
		const file = realTranscript();
		const prepared = await prepareTranscriptForOpen(file);
		expect(prepared).toMatchObject({ healed: 0, read: true });
		const opened = await openTurnSession({ cwd, agentDir, sessionFile: file });
		expect(opened.sessionFile).toBe(file);
		opened.dispose();
	});

	it("文件稳定之后，每次重开都走缓存，不再读盘也不动文件", async () => {
		const file = realTranscript();
		const first = await open(file);
		first.dispose();
		// 首次打开会追加一条 thinking_level_change，签名随之变化——再校验一次把新签名记上
		const resync = await prepareTranscriptForOpen(file, "generic", dataDir);
		expect(resync).toMatchObject({ healed: 0, path: "fast" });
		const mtimeBefore = statSync(file).mtimeMs;
		for (let i = 0; i < 3; i++) {
			const again = await prepareTranscriptForOpen(file, "generic", dataDir);
			expect(again).toMatchObject({ read: false, path: "fast" });
		}
		await TranscriptHealthStore.open(dataDir)!.flush();
		simulateRestart();
		const afterRestart = await prepareTranscriptForOpen(file, "generic", dataDir);
		expect(afterRestart).toMatchObject({ read: false, path: "fast" });
		expect(statSync(file).mtimeMs).toBe(mtimeBefore);
	});
});
