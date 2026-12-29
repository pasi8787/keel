import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startRealSeat } from "../testing/real-env/index.js";
import { MockAgentDriver } from "./drivers/mock-driver.js";

const dirs: string[] = [];

function tempCwd(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-turn-verdict-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** 驱动接不住这一轮（例如 ACP 进程起不来）：起轮就失败。 */
class ThrowingDriver extends MockAgentDriver {
	async sendPrompt(): Promise<void> {
		throw new Error("driver refused to start (acp spawn failed)");
	}
}

describe("通用引擎的受理结论（#1270）", () => {
	it("正常一轮：prompt 返回受理成功", async () => {
		const seat = await startRealSeat();
		try {
			await expect(seat.session.prompt("你好")).resolves.toMatchObject({ ok: true });
		} finally {
			await seat.dispose();
		}
	});

	it("起轮失败（驱动没接住）：prompt 返回 ok:false，错误通知照旧", async () => {
		const seat = await startRealSeat({ driverFactory: (cwd) => new ThrowingDriver(cwd) });
		try {
			const verdict = (await seat.session.prompt("干活")) as { ok: boolean; error?: string };
			expect(verdict.ok).toBe(false);
			expect(verdict.error).toMatch(/driver refused to start/);
			expect(seat.notices().join("\n")).toMatch(/驱动执行异常/);
		} finally {
			await seat.dispose();
		}
	});

	it("定时任务走 chatFromScheduler：没起轮的一轮不再报成功", async () => {
		const cwd = tempCwd();
		const seat = await startRealSeat({ cwd, driverFactory: (dir) => new ThrowingDriver(dir) });
		try {
			const result = await seat.service.chatFromScheduler({
				id: "t-verdict",
				name: "起轮失败的任务",
				cwd,
				prompt: "干活",
			});
			expect(result.ok).toBe(false);
			expect(result.error).toMatch(/driver refused to start/);
		} finally {
			await seat.dispose();
		}
	});
});
