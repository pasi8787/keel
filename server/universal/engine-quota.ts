import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EngineQuotaPool, EngineQuotaSnapshot } from "../../shared/protocol.js";

const STALE_AFTER_MS = 30 * 60 * 1000;

function parseResetTimestamp(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
		return raw < 1e12 ? raw * 1000 : raw;
	}
	if (typeof raw === "string" && raw.trim()) {
		const ms = Date.parse(raw);
		if (Number.isFinite(ms) && ms > 0) return ms;
	}
	return undefined;
}

function clampPercent(val: unknown): number | undefined {
	if (typeof val !== "number" || !Number.isFinite(val)) return undefined;
	return Math.max(0, Math.min(100, Math.round(val)));
}

function poolFromRateWindow(label: string, raw: unknown): EngineQuotaPool | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const rec = raw as Record<string, unknown>;
	const used = clampPercent(rec.used_percent ?? rec.usedPercent);
	const remaining =
		clampPercent(rec.remaining_percent ?? rec.remainingPercent) ?? (used !== undefined ? 100 - used : undefined);
	if (remaining === undefined) return undefined;
	const windowMinutes = typeof rec.window_minutes === "number" ? rec.window_minutes : undefined;
	const windowLabel =
		typeof rec.windowLabel === "string"
			? rec.windowLabel
			: windowMinutes
				? windowMinutes >= 60
					? `${Math.round(windowMinutes / 60)}h`
					: `${windowMinutes}m`
				: undefined;
	const resetAt = parseResetTimestamp(rec.resets_at ?? rec.reset_at ?? rec.resetAt);
	return {
		label,
		remainingPercent: remaining,
		...(windowLabel ? { windowLabel } : {}),
		...(resetAt ? { resetAt } : {}),
	};
}

/**
 * 从 Codex 本地状态/会话缓存提取最近一次 rate_limits 快照（#1033）。
 */
export function parseCodexRateLimits(raw: unknown, updatedAt = Date.now()): EngineQuotaSnapshot | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Record<string, unknown>;
	const rateLimits = (rec.rate_limits ?? rec.rateLimits ?? rec) as Record<string, unknown>;
	const primary = poolFromRateWindow("5h", rateLimits.primary);
	const secondary = poolFromRateWindow("weekly", rateLimits.secondary);
	const pools = [primary, secondary].filter((p): p is EngineQuotaPool => Boolean(p));
	const creditsRec =
		rateLimits.credits && typeof rateLimits.credits === "object"
			? (rateLimits.credits as Record<string, unknown>)
			: undefined;
	const creditsBalance =
		creditsRec && typeof creditsRec.balance === "number" && Number.isFinite(creditsRec.balance)
			? creditsRec.balance
			: undefined;
	if (pools.length === 0 && creditsBalance === undefined) return null;
	const stale = Date.now() - updatedAt > STALE_AFTER_MS;
	return {
		engine: "codex",
		status: stale ? "stale" : "ok",
		...(primary ? { primary } : pools[0] ? { primary: pools[0] } : {}),
		...(pools.length > 0 ? { pools } : {}),
		...(creditsBalance !== undefined ? { credits: { label: "Credits", remaining: creditsBalance } } : {}),
		updatedAt,
	};
}

function findLatestFile(dir: string, maxDepth: number): { path: string; mtimeMs: number } | null {
	if (maxDepth < 0 || !existsSync(dir)) return null;
	let best: { path: string; mtimeMs: number } | null = null;
	try {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				const sub = findLatestFile(full, maxDepth - 1);
				if (sub && (!best || sub.mtimeMs > best.mtimeMs)) best = sub;
			} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				const st = statSync(full);
				if (!best || st.mtimeMs > best.mtimeMs) best = { path: full, mtimeMs: st.mtimeMs };
			}
		}
	} catch {}
	return best;
}

function probeCodexQuota(codexHome = join(homedir(), ".codex")): EngineQuotaSnapshot {
	try {
		const latest = findLatestFile(join(codexHome, "sessions"), 4);
		if (!latest) {
			return { engine: "codex", status: "unsupported", updatedAt: Date.now() };
		}
		const text = readFileSync(latest.path, "utf8");
		const lines = text.trim().split("\n");
		for (let i = lines.length - 1; i >= Math.max(0, lines.length - 40); i--) {
			try {
				const parsed = JSON.parse(lines[i]) as Record<string, unknown>;
				const payload = (parsed.payload ?? parsed) as Record<string, unknown>;
				if (payload?.rate_limits || payload?.rateLimits) {
					const snap = parseCodexRateLimits(payload, latest.mtimeMs);
					if (snap) return snap;
				}
			} catch {}
		}
		return { engine: "codex", status: "unsupported", updatedAt: Date.now() };
	} catch (err) {
		return {
			engine: "codex",
			status: "error",
			updatedAt: Date.now(),
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export function parseAgyQuota(raw: unknown, updatedAt = Date.now()): EngineQuotaSnapshot | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Record<string, unknown>;
	const quotaObj = (rec.quota && typeof rec.quota === "object" ? rec.quota : rec) as Record<string, unknown>;
	const pools: EngineQuotaPool[] = [];
	const remaining = clampPercent(
		quotaObj.remaining_percent ?? quotaObj.remainingPercent ?? quotaObj.percentRemaining ?? quotaObj.remaining,
	);
	if (remaining !== undefined) {
		pools.push({
			label: typeof quotaObj.label === "string" ? quotaObj.label : "Quota",
			remainingPercent: remaining,
			...(typeof quotaObj.window === "string" ? { windowLabel: quotaObj.window } : {}),
			...(parseResetTimestamp(quotaObj.reset_at ?? quotaObj.resetAt)
				? { resetAt: parseResetTimestamp(quotaObj.reset_at ?? quotaObj.resetAt) }
				: {}),
		});
	}
	if (Array.isArray(quotaObj.pools)) {
		for (const item of quotaObj.pools) {
			if (!item || typeof item !== "object") continue;
			const p = item as Record<string, unknown>;
			const pct = clampPercent(p.remaining_percent ?? p.remainingPercent ?? p.remaining);
			if (pct === undefined) continue;
			pools.push({
				label: typeof p.label === "string" && p.label ? p.label : "Pool",
				remainingPercent: pct,
				...(typeof p.windowLabel === "string" ? { windowLabel: p.windowLabel } : {}),
				...(parseResetTimestamp(p.reset_at ?? p.resetAt)
					? { resetAt: parseResetTimestamp(p.reset_at ?? p.resetAt) }
					: {}),
			});
		}
	}
	const creditsVal =
		typeof rec.credits === "number" && Number.isFinite(rec.credits)
			? rec.credits
			: rec.credits &&
				  typeof rec.credits === "object" &&
				  typeof (rec.credits as Record<string, unknown>).remaining === "number"
				? ((rec.credits as Record<string, unknown>).remaining as number)
				: undefined;
	if (pools.length === 0 && creditsVal === undefined) return null;
	const stale = Date.now() - updatedAt > STALE_AFTER_MS;
	return {
		engine: "agy",
		status: stale ? "stale" : "ok",
		...(pools[0] ? { primary: pools[0] } : {}),
		...(pools.length > 0 ? { pools } : {}),
		...(creditsVal !== undefined ? { credits: { label: "Credits", remaining: creditsVal } } : {}),
		updatedAt,
	};
}

function probeAgyQuota(agyHome?: string): EngineQuotaSnapshot {
	const candidates = agyHome
		? [join(agyHome, "quota.json"), join(agyHome, "status.json")]
		: [
				join(homedir(), ".antigravity", "quota.json"),
				join(homedir(), ".antigravity", "status.json"),
				join(homedir(), ".gemini", "antigravity", "quota.json"),
				join(homedir(), ".gemini", "antigravity", "status.json"),
			];
	for (const file of candidates) {
		if (!existsSync(file)) continue;
		try {
			const st = statSync(file);
			const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
			const snap = parseAgyQuota(parsed, st.mtimeMs);
			if (snap) return snap;
		} catch (err) {
			return {
				engine: "agy",
				status: "error",
				updatedAt: Date.now(),
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}
	return { engine: "agy", status: "unsupported", updatedAt: Date.now() };
}

export function probeEngineQuota(
	engine: string,
	opts: { codexHome?: string; agyHome?: string } = {},
): EngineQuotaSnapshot {
	if (engine === "codex") {
		return probeCodexQuota(opts.codexHome);
	}
	if (engine === "agy") {
		return probeAgyQuota(opts.agyHome);
	}
	return {
		engine,
		status: "unsupported",
		updatedAt: Date.now(),
	};
}

/**
 * 通过 `codex app-server` JSON-RPC 主动读取 `account/rateLimits/read`（超时自动清理子进程）。
 */
export function probeCodexQuotaRpc(executablePath = "codex", timeoutMs = 2500): Promise<EngineQuotaSnapshot | null> {
	return new Promise((resolve) => {
		let settled = false;
		let buf = "";
		let child: ReturnType<typeof spawn> | undefined;
		const finish = (val: EngineQuotaSnapshot | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				child?.kill("SIGKILL");
			} catch {}
			resolve(val);
		};
		const timer = setTimeout(() => finish(null), timeoutMs);
		try {
			child = spawn(executablePath, ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
		} catch {
			finish(null);
			return;
		}
		child.on("error", () => finish(null));
		child.on("exit", () => finish(null));
		child.stdout?.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim()) continue;
				try {
					const msg = JSON.parse(line) as Record<string, unknown>;
					if (msg.id === 1 && msg.result !== undefined) {
						child?.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read" })}\n`);
					} else if (msg.id === 2) {
						const res = msg.result as Record<string, unknown> | undefined;
						finish(res ? parseCodexRateLimits(res, Date.now()) : null);
					}
				} catch {}
			}
		});
		child.stdin?.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { clientInfo: { name: "keel", version: "1.0.0" } },
			})}\n`,
		);
	});
}

export async function probeEngineQuotaAsync(
	engine: string,
	opts: { codexHome?: string; agyHome?: string; refresh?: boolean; codexExecutable?: string } = {},
): Promise<EngineQuotaSnapshot> {
	if (engine === "codex") {
		if (opts.refresh) {
			const rpcSnap = await probeCodexQuotaRpc(opts.codexExecutable);
			if (rpcSnap) return rpcSnap;
		}
		const local = probeCodexQuota(opts.codexHome);
		if (local.status === "ok" || local.status === "stale") return local;
		const rpcSnap = await probeCodexQuotaRpc(opts.codexExecutable);
		return rpcSnap ?? local;
	}
	return probeEngineQuota(engine, opts);
}
