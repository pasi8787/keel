import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Conversation, ConversationRegistry } from "../kernel/conversation/index.js";
import type { ConversationId } from "../contracts/ids.js";
import { deleteProjectSessions, deleteSession } from "./session-delete.js";
import { normalizePathKey } from "../projects-schema.js";
import { TranscriptHealthStore, resetTranscriptHealthStoreForTest } from "../transcript-health-store.js";
import { resetHealthyTranscriptCacheForTest } from "../compaction-markers.js";
import { resetHealthyDanglingCacheForTest } from "../dangling-tools.js";
import { prepareTranscriptForOpen } from "../transcript-prepare.js";

/**
 * 删会话的真机回归：删除成功要摘掉磁盘健康索引里的签名，
 * 否则同一路径再次被占用时会继承旧的「健康」结论，跳过修复扫描。
 */

let root: string;
let cwd: string;
let sessionDir: string;
let dataDir: string;
let notices: string[];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "session-delete-real-"));
	cwd = join(root, "work");
	sessionDir = join(root, "sessions");
	dataDir = join(root, "data");
	for (const dir of [cwd, sessionDir, dataDir]) mkdirSync(dir, { recursive: true });
	resetHealthyTranscriptCacheForTest();
	resetHealthyDanglingCacheForTest();
	resetTranscriptHealthStoreForTest();
	notices = [];
});

afterEach(() => {
	resetHealthyTranscriptCacheForTest();
	resetHealthyDanglingCacheForTest();
	resetTranscriptHealthStoreForTest();
	rmSync(root, { recursive: true, force: true });
});

function realTranscript(): string {
	const manager = SessionManager.create(cwd, sessionDir);
	manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "要删掉的对话" }],
		timestamp: Date.parse("2026-01-01T00:00:00.000Z"),
	});
	return manager.getSessionFile()!;
}

/** 索引文件里的键（已归一化路径）。 */
function indexKeys(): string[] {
	const raw = JSON.parse(readFileSync(join(dataDir, "cache", "transcript-health.json"), "utf8")) as {
		records?: Record<string, string>;
	};
	return Object.keys(raw.records ?? {});
}

function deps(registry: ConversationRegistry<Conversation>, allowed = true) {
	return {
		registry,
		transport: () =>
			({
				isClosed: () => false,
				send: (message: { text?: string }) => void notices.push(message.text ?? ""),
			}) as never,
		historyScanFor: () => ({}),
		historyState: () => new Map(),
		switchSessionTo: async () => {},
		createBlankConversation: () => {},
		now: () => 2_000,
		refreshSessions: () => {},
		isAllowedPath: () => allowed,
		forgetTranscriptHealth: (path: string) => TranscriptHealthStore.open(dataDir)?.forget(path),
	};
}

describe("deleteSession 与转录健康索引", () => {
	it("删掉转录后，磁盘健康索引里也不再有它", async () => {
		const file = realTranscript();
		await prepareTranscriptForOpen(file, "generic", dataDir);
		const store = TranscriptHealthStore.open(dataDir)!;
		await store.flush();
		expect(indexKeys()).toContain(normalizePathKey(file));

		const registry = new ConversationRegistry<Conversation>();
		await deleteSession(deps(registry), file);

		expect(existsSync(file)).toBe(false);
		await store.flush();
		expect(indexKeys()).not.toContain(normalizePathKey(file));
		// 模拟重启：磁盘索引重读之后，这个路径不再被当成健康转录
		resetTranscriptHealthStoreForTest();
		resetHealthyTranscriptCacheForTest();
		resetHealthyDanglingCacheForTest();
		expect(await TranscriptHealthStore.open(dataDir)!.lookup(file, "0:0")).toBe(false);
	});

	it("路径不在允许范围内时拒绝删除，索引也不动", async () => {
		const file = realTranscript();
		await prepareTranscriptForOpen(file, "generic", dataDir);
		const store = TranscriptHealthStore.open(dataDir)!;
		await store.flush();

		const registry = new ConversationRegistry<Conversation>();
		await deleteSession(deps(registry, false), file);

		expect(existsSync(file)).toBe(true);
		expect(notices.join("\n")).toContain("只能删除会话目录中的对话记录");
		expect(indexKeys()).toContain(normalizePathKey(file));
	});

	it("文件已经不存在时按「已不存在」提示，不误删别的路径", async () => {
		const file = realTranscript();
		const other = realTranscript();
		rmSync(file);
		await prepareTranscriptForOpen(other, "generic", dataDir);
		const store = TranscriptHealthStore.open(dataDir)!;
		await store.flush();

		const registry = new ConversationRegistry<Conversation>();
		await deleteSession(deps(registry), file);

		expect(notices.join("\n")).toContain("该对话记录已不存在");
		expect(existsSync(other)).toBe(true);
		expect(indexKeys()).toContain(normalizePathKey(other));
	});

	it("删掉修过的会话时，修复留下的 .bak 一起带走", async () => {
		const file = realTranscript();
		appendFileSync(
			file,
			`${JSON.stringify({
				type: "custom",
				id: "pi-web-ui-compaction-pending-real-del",
				parentId: null,
				customType: "pi-web-ui/compaction-pending",
			})}
`,
		);
		await prepareTranscriptForOpen(file, "generic", dataDir);
		expect(existsSync(`${file}.bak`)).toBe(true);

		const registry = new ConversationRegistry<Conversation>();
		await deleteSession(deps(registry), file);

		expect(existsSync(file)).toBe(false);
		expect(existsSync(`${file}.bak`)).toBe(false);
	});

	it("删掉整个项目的会话：每个转录都从健康索引里摘掉", async () => {
		const files = [realTranscript(), realTranscript(), realTranscript()];
		for (const file of files) await prepareTranscriptForOpen(file, "generic", dataDir);
		const store = TranscriptHealthStore.open(dataDir)!;
		await store.flush();
		for (const file of files) expect(indexKeys()).toContain(normalizePathKey(file));

		const registry = new ConversationRegistry<Conversation>();
		const projectDeps = {
			...deps(registry),
			historyScanFor: () => ({ root: sessionDir, matchCwd: cwd }),
		};
		await deleteProjectSessions(projectDeps, cwd);

		for (const file of files) expect(existsSync(file)).toBe(false);
		await store.flush();
		for (const file of files) expect(indexKeys()).not.toContain(normalizePathKey(file));
	});

	it("删除正在运行的对话会被拦下，文件留在原地", async () => {
		const file = realTranscript();
		const registry = new ConversationRegistry<Conversation>();
		const conv = new Conversation({
			id: "c-run" as ConversationId,
			clientId: "cli",
			cwd,
			kind: "user",
			createdAt: 1_000,
			sessionFile: file,
		});
		conv.beginTurn(1_000);
		registry.add(conv);
		registry.activate("c-run" as ConversationId);

		await deleteSession(deps(registry), file);

		expect(existsSync(file)).toBe(true);
		expect(notices.join("\n")).toContain("该对话正在运行中");
		expect(registry.has("c-run" as ConversationId)).toBe(true);
	});
});
