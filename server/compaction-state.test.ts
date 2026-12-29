import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { consumeInterrupted, finish, mark, markSync } from "./compaction-state.js";

const dirs: string[] = [];

function tempSession(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-compaction-state-"));
	dirs.push(dir);
	const file = join(dir, "session_2026-01-01T00-00-00_11111111-2222-3333-4444-555555555555.jsonl");
	writeFileSync(file, "");
	return file;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("compaction-state 标记文件（#1273）", () => {
	it("mark 落盘、finish 删除：同一轮里紧挨着调用不会留下残留标记", () => {
		const file = tempSession();
		const marker = `${file}.compaction-state.json`;
		markSync(file, { reason: "manual", startedAt: 1 });
		expect(readFileSync(marker, "utf8")).toContain('"reason": "manual"');
		expect(finish(file)).toBe(true);
		expect(consumeInterrupted(file)).toBeUndefined();
	});

	it("mark 同步落盘：调用返回时标记已经在磁盘上（真中断仍然可判）", () => {
		const file = tempSession();
		void mark(file, { reason: "auto", startedAt: 7 });
		const consumed = consumeInterrupted(file);
		expect(consumed).toEqual({ reason: "auto", startedAt: 7 });
		// consume 读完即清，不会重复报中断
		expect(consumeInterrupted(file)).toBeUndefined();
	});

	it("没有标记时 consumeInterrupted 返回 undefined；空文件/脏数据不误判", () => {
		const file = tempSession();
		expect(consumeInterrupted(file)).toBeUndefined();
		writeFileSync(`${file}.compaction-state.json`, "not json");
		expect(() => consumeInterrupted(file)).toThrow();
	});

	it("file 为空时不碰磁盘", () => {
		expect(markSync(undefined, { reason: "manual", startedAt: 1 })).toBe(false);
		expect(finish("")).toBe(false);
		expect(consumeInterrupted(null)).toBeUndefined();
	});
});
