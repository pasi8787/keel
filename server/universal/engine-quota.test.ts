import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCodexRateLimits, probeEngineQuota } from "./engine-quota.js";

const dirs: string[] = [];

afterEach(() => {
	while (dirs.length > 0) {
		rmSync(dirs.pop()!, { recursive: true, force: true });
	}
});

describe("engine-quota", () => {
	it("parseCodexRateLimits 提取订阅配额与额外积分", () => {
		const snap = parseCodexRateLimits(
			{
				rate_limits: {
					primary: { used_percent: 25, window_minutes: 300, resets_at: 1_800_000_000 },
					secondary: { used_percent: 10, window_minutes: 10080 },
					credits: { balance: 42 },
				},
			},
			Date.now(),
		);
		expect(snap).not.toBeNull();
		expect(snap!.status).toBe("ok");
		expect(snap!.primary?.remainingPercent).toBe(75);
		expect(snap!.primary?.windowLabel).toBe("5h");
		expect(snap!.pools).toHaveLength(2);
		expect(snap!.credits?.remaining).toBe(42);
	});

	it("probeEngineQuota 从 Codex 会话文件读取最近限流快照，不支持的引擎明确返回 unsupported", () => {
		const home = mkdtempSync(join(tmpdir(), "keel-codex-quota-"));
		dirs.push(home);
		const sessDir = join(home, "sessions", "2026", "12");
		mkdirSync(sessDir, { recursive: true });
		writeFileSync(
			join(sessDir, "rollout-1.jsonl"),
			`${JSON.stringify({ payload: { rate_limits: { primary: { used_percent: 40, window_minutes: 300 } } } })}\n`,
		);
		const codexQuota = probeEngineQuota("codex", { codexHome: home });
		expect(codexQuota.status).toBe("ok");
		expect(codexQuota.primary?.remainingPercent).toBe(60);

		const piQuota = probeEngineQuota("pi");
		expect(piQuota.status).toBe("unsupported");
	});

	it("probeEngineQuota 支持读取 Antigravity 本地 quota.json 与 credits", () => {
		const agyHome = mkdtempSync(join(tmpdir(), "keel-agy-quota-"));
		dirs.push(agyHome);
		writeFileSync(
			join(agyHome, "quota.json"),
			JSON.stringify({ quota: { remainingPercent: 82, label: "Pro" }, credits: 120 }),
		);
		const agyQuota = probeEngineQuota("agy", { agyHome });
		expect(agyQuota.status).toBe("ok");
		expect(agyQuota.primary?.remainingPercent).toBe(82);
		expect(agyQuota.credits?.remaining).toBe(120);
	});
});
