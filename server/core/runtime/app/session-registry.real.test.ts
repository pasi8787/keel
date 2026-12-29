import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Conversation } from "../kernel/conversation/index.js";
import { SessionRegistry } from "./session-registry.js";
import { SessionUnavailableError } from "./session-registry.js";
import { resetHealthyTranscriptCacheForTest } from "../compaction-markers.js";
import { resetHealthyDanglingCacheForTest } from "../dangling-tools.js";
import { resetTranscriptHealthStoreForTest } from "../transcript-health-store.js";

/**
 * 对话管理的真机回归：真 `SessionRegistry` + 真 `SessionManager` + 真转录文件。
 * 钉的是「打开 / 复用 / 并发 / 关闭 / 重开 / 文件没了」这几步不许出岔子。
 */

let root: string;
let cwd: string;
let sessionDir: string;
let agentDir: string;
let dataDir: string;
let closedIds: string[];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "registry-real-"));
	cwd = join(root, "work");
	sessionDir = join(root, "sessions");
	agentDir = join(root, "agent");
	dataDir = join(root, "data");
	for (const dir of [cwd, sessionDir, agentDir, dataDir]) mkdirSync(dir, { recursive: true });
	resetHealthyTranscriptCacheForTest();
	resetHealthyDanglingCacheForTest();
	resetTranscriptHealthStoreForTest();
	closedIds = [];
});

afterEach(() => {
	resetHealthyTranscriptCacheForTest();
	resetHealthyDanglingCacheForTest();
	resetTranscriptHealthStoreForTest();
	rmSync(root, { recursive: true, force: true });
});

function realTranscript(text = "第一句"): string {
	const manager = SessionManager.create(cwd, sessionDir);
	manager.appendMessage({
		role: "user",
		content: [{ type: "text", text }],
		timestamp: Date.parse("2026-01-01T00:00:00.000Z"),
	});
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `回答：${text}` }],
		timestamp: Date.parse("2026-01-01T00:00:01.000Z"),
	} as never);
	return manager.getSessionFile()!;
}

function registry(): SessionRegistry {
	return new SessionRegistry({
		agentDir,
		dataDir,
		clientId: "real-client",
		onClosed: (id) => closedIds.push(id),
	});
}

function conversation(id: string, sessionFile: string | undefined): Conversation {
	return new Conversation({
		id,
		clientId: "real-client",
		cwd,
		kind: "user",
		createdAt: 1_000,
		...(sessionFile ? { sessionFile } : {}),
	});
}

describe("SessionRegistry 真机对话管理", () => {
	it("打开真转录：复用原文件，不新建，也不重复开", async () => {
		const file = realTranscript();
		const reg = registry();
		const conv = conversation("c-1", file);

		const opened = await reg.ensure(conv);
		expect(opened.sessionFile).toBe(file);
		expect(reg.has("c-1")).toBe(true);
		expect(reg.openCount()).toBe(1);

		const again = await reg.ensure(conv);
		expect(again).toBe(opened);
		expect(reg.openCount()).toBe(1);
		reg.closeAll();
	});

	it("并发打开同一对话只开一次", async () => {
		const file = realTranscript();
		const reg = registry();
		const conv = conversation("c-1", file);

		const [a, b, c] = await Promise.all([reg.ensure(conv), reg.ensure(conv), reg.ensure(conv)]);
		expect(a).toBe(b);
		expect(b).toBe(c);
		expect(reg.openCount()).toBe(1);
		expect(readFileSync(file, "utf8")).toContain("第一句");
		reg.closeAll();
	});

	it("关闭后能重开，历史消息一条不丢", async () => {
		const file = realTranscript();
		const reg = registry();
		const conv = conversation("c-1", file);

		const first = await reg.ensure(conv);
		expect(first.getEntries?.().length).toBe(3);
		reg.close("c-1");
		expect(reg.has("c-1")).toBe(false);
		expect(closedIds).toEqual(["c-1"]);

		const reopened = await reg.ensure(conv);
		expect(reopened.sessionFile).toBe(file);
		expect(reopened.getEntries?.().length).toBeGreaterThanOrEqual(3);
		expect(readFileSync(file, "utf8")).toContain("第一句");
		reg.closeAll();
	});

	it("转录文件被删掉后打开失败，且不假装新建、不留注册表脏数据", async () => {
		const file = realTranscript();
		rmSync(file);
		const reg = registry();
		const conv = conversation("c-1", file);

		await expect(reg.ensure(conv)).rejects.toThrow(/转录文件不存在/);
		expect(reg.has("c-1")).toBe(false);
		expect(reg.openCount()).toBe(0);
		expect(existsSync(file)).toBe(false);
		reg.closeAll();
	});

	it("打开失败后可以重试成功（失败不污染状态）", async () => {
		const file = realTranscript();
		const lines = readFileSync(file, "utf8").split("\n");
		const header = JSON.parse(lines[0]!) as Record<string, unknown>;
		header.version = 99;
		lines[0] = JSON.stringify(header);
		const broken = lines.join("\n");
		writeFileSync(file, broken);

		const reg = registry();
		const conv = conversation("c-1", file);
		await expect(reg.ensure(conv)).rejects.toThrow(/格式版本/);
		expect(reg.has("c-1")).toBe(false);

		// 版本改回来之后同一个 registry 还能正常打开
		header.version = 3;
		lines[0] = JSON.stringify(header);
		require("node:fs").writeFileSync(file, lines.join("\n"));
		const opened = await reg.ensure(conv);
		expect(opened.sessionFile).toBe(file);
		expect(reg.has("c-1")).toBe(true);
		reg.closeAll();
	});

	it("closeAll 之后拒绝再开（disposed）", async () => {
		const file = realTranscript();
		const reg = registry();
		const conv = conversation("c-1", file);
		await reg.ensure(conv);
		reg.closeAll();
		expect(reg.openCount()).toBe(0);
		await expect(reg.ensure(conv)).rejects.toBeInstanceOf(SessionUnavailableError);
	});

	it("两个对话共用同一个转录文件互不影响", async () => {
		const file = realTranscript();
		const reg = registry();
		const a = conversation("c-a", file);
		const b = conversation("c-b", file);
		const openedA = await reg.ensure(a);
		const openedB = await reg.ensure(b);
		expect(openedA.sessionFile).toBe(file);
		expect(openedB.sessionFile).toBe(file);
		expect(reg.openCount()).toBe(2);
		reg.close("c-a");
		expect(reg.has("c-a")).toBe(false);
		expect(reg.has("c-b")).toBe(true);
		expect(readFileSync(file, "utf8")).toContain("第一句");
		reg.closeAll();
	});
});
