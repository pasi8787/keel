import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classifyTranscriptLine, repairSessionTranscript } from "./compaction-markers.js";
import { scanTranscriptForRepair } from "./transcript-scan.js";

const header = JSON.stringify({ type: "session", id: "sess-1", cwd: "/tmp" });

function msg(id: string, parentId: string | null, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: [{ type: "text", text: `text ${id}` }] },
		...extra,
	});
}

function bigMsg(id: string, parentId: string | null): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "assistant", content: [{ type: "text", text: "x".repeat(4000) }] },
	});
}

describe("scanTranscriptForRepair", () => {
	let dir: string;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "scan-test-"));
	});
	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	let seq = 0;
	const scan = async (lines: string[]) => {
		const file = join(dir, `f${seq++}.jsonl`);
		writeFileSync(file, `${lines.join("\n")}\n`);
		return scanTranscriptForRepair(file);
	};

	it("线性主链判为干净", async () => {
		await expect(scan([header, msg("u0", null), msg("a0", "u0"), msg("r0", "a0")])).resolves.toEqual({
			clean: true,
			reason: "clean",
		});
	});

	it("长行（超 260 字符头）也走同一条链", async () => {
		await expect(scan([header, bigMsg("b0", null), bigMsg("b1", "b0")])).resolves.toEqual({
			clean: true,
			reason: "clean",
		});
	});

	it("重复 id 判为 duplicate-id", async () => {
		await expect(scan([header, msg("u0", null), msg("u0", "u0")])).resolves.toEqual({
			clean: false,
			reason: "duplicate-id",
		});
	});

	it("未收尾的 compaction 标记判为 pending-marker", async () => {
		const pending = JSON.stringify({
			type: "custom",
			id: "pi-web-ui-compaction-pending-abc",
			parentId: "u0",
			customType: "pi-web-ui/compaction-pending",
		});
		await expect(scan([header, msg("u0", null), pending])).resolves.toEqual({
			clean: false,
			reason: "pending-marker",
		});
	});

	it("父链成环判为 cycle", async () => {
		await expect(scan([header, msg("a", "b"), msg("b", "a")])).resolves.toEqual({
			clean: false,
			reason: "cycle",
		});
	});

	it("自环判为 cycle", async () => {
		await expect(scan([header, msg("a", "a")])).resolves.toEqual({ clean: false, reason: "cycle" });
	});

	it("两个叶子判为 branch-order", async () => {
		await expect(scan([header, msg("u0", null), msg("a0", "u0"), msg("a1", "u0")])).resolves.toEqual({
			clean: false,
			reason: "branch-order",
		});
	});

	it("唯一叶子不是最后一条时判为 branch-order", async () => {
		// a 的父 b 在后面出现：叶子是 a（下标 0），尾条目是 b
		await expect(scan([header, msg("a", "b"), msg("b", null)])).resolves.toEqual({
			clean: false,
			reason: "branch-order",
		});
	});

	it("header 出现在条目之后判为 branch-order", async () => {
		await expect(scan([msg("u0", null), header])).resolves.toEqual({ clean: false, reason: "branch-order" });
	});

	it("坏行（截断）不算条目", async () => {
		const truncated = '{"type":"message","id":"u1","parentId":"u0","message":{"role":"user"';
		await expect(scan([header, msg("u0", null), truncated])).resolves.toEqual({ clean: true, reason: "clean" });
	});

	it("长行被截断时也不算条目", async () => {
		const truncated = bigMsg("b1", "b0").slice(0, -50);
		await expect(scan([header, bigMsg("b0", null), truncated])).resolves.toEqual({
			clean: true,
			reason: "clean",
		});
	});

	it("空文件与只有 header 的文件判为干净", async () => {
		await expect(scan([])).resolves.toEqual({ clean: true, reason: "clean" });
		await expect(scan([header])).resolves.toEqual({ clean: true, reason: "clean" });
	});

	it("读不到的文件判为 unreadable", async () => {
		await expect(scanTranscriptForRepair(join(dir, "missing.jsonl"))).resolves.toEqual({
			clean: false,
			reason: "unreadable",
		});
	});
});

describe("classifyTranscriptLine", () => {
	it("识别 message 条目", () => {
		expect(classifyTranscriptLine(msg("u0", null))).toEqual({
			entity: true,
			id: "u0",
			parentId: null,
			marker: null,
			header: false,
		});
	});

	it("识别 session 头", () => {
		expect(classifyTranscriptLine(header)).toEqual({
			entity: true,
			id: "sess-1",
			parentId: null,
			marker: null,
			header: true,
		});
	});

	it("空行与空白行不算条目", () => {
		expect(classifyTranscriptLine("")).toEqual({
			entity: false,
			id: null,
			parentId: null,
			marker: null,
			header: false,
		});
		expect(classifyTranscriptLine("  \t ")).toEqual({
			entity: false,
			id: null,
			parentId: null,
			marker: null,
			header: false,
		});
	});

	it("带空格的 JSON 也能读", () => {
		const pretty = '{"type": "message", "id": "u9", "parentId": "u8"}';
		expect(classifyTranscriptLine(pretty)).toEqual({
			entity: true,
			id: "u9",
			parentId: "u8",
			marker: null,
			header: false,
		});
	});

	it("data 里出现 type/id 不会被当成条目字段", () => {
		const custom = JSON.stringify({
			type: "custom",
			id: "c1",
			parentId: "u0",
			customType: "pi-web-ui/compaction-done",
			data: { type: "message", id: "fake", parentId: "fake-parent" },
		});
		expect(classifyTranscriptLine(custom)).toEqual({
			entity: true,
			id: "c1",
			parentId: "u0",
			marker: "done",
			header: false,
		});
	});

	it("头里放不下 id 时回退到完整解析", () => {
		const late = JSON.stringify({
			type: "message",
			parentId: null,
			pad: "y".repeat(400),
			id: "u7",
		});
		expect(classifyTranscriptLine(late)).toEqual({
			entity: true,
			id: "u7",
			parentId: null,
			marker: null,
			header: false,
		});
	});

	it("含转义字符的 message 行仍能读出 id", () => {
		const escaped = JSON.stringify({
			type: "message",
			id: "u5",
			parentId: null,
			message: { role: "user", content: [{ type: "text", text: 'a"b\\c' }] },
		});
		expect(classifyTranscriptLine(escaped).id).toBe("u5");
	});
});

describe("repairSessionTranscript", () => {
	it("干净的转录不改动", () => {
		const raw = `${[header, msg("u0", null), bigMsg("a0", "u0")].join("\n")}\n`;
		const result = repairSessionTranscript(raw);
		expect(result.changed).toBe(false);
		expect(result.text).toBe(raw);
	});

	it("删掉未收尾的 compaction 标记并把子条目接回它的父", () => {
		const pending = JSON.stringify({
			type: "custom",
			id: "pi-web-ui-compaction-pending-1",
			parentId: "u0",
			customType: "pi-web-ui/compaction-pending",
		});
		const raw = [header, msg("u0", null), pending, msg("a0", "pi-web-ui-compaction-pending-1")].join("\n");
		const result = repairSessionTranscript(raw);
		expect(result.changed).toBe(true);
		expect(result.removedPending).toBe(1);
		expect(result.text).not.toContain("compaction-pending");
		const kept = result.text.split("\n").find((l) => l.includes('"a0"'))!;
		expect(JSON.parse(kept).parentId).toBe("u0");
	});

	it("重复 id 会被改名，长行内容不丢", () => {
		const raw = [header, bigMsg("a0", null), bigMsg("a0", "a0"), msg("u1", "a0")].join("\n");
		const result = repairSessionTranscript(raw);
		expect(result.changed).toBe(true);
		expect(result.renamedIds).toBe(1);
		const lines = result.text.split("\n").filter((l) => l.includes('"type":"message"'));
		expect(lines).toHaveLength(3);
		const renamed = lines.map((l) => JSON.parse(l));
		expect(new Set(renamed.map((e) => e.id)).size).toBe(3);
		const longOne = renamed.find((e) => e.id.startsWith("a0"));
		expect(longOne.message.content[0].text).toHaveLength(4000);
	});
});
