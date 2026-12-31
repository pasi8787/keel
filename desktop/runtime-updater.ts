/**
 * 运行时更新通道（P2）：检查清单 → 下载归档 → 校验 → 解包暂存。
 *
 * 边界（见 docs/archive/architecture-desktop-runtime.md §七）：
 * - **不在本模块碰"切换"**：改指针、重启服务、健康检查、失败回滚都由注入的 `applySwitch` 完成
 *   （那边要碰 Electron 的 `serverProc`，而这里保持纯 Node，可在 vitest 里跑）。
 * - 下载/解包只落在 `<runtimeRoot>/downloads/`，全部校验通过才 rename 进 `<runtimeRoot>/<version>`；
 *   失败/取消都把半成品删掉，绝不留下"看起来装好了"的残废目录。
 * - 只认 https；`http` 仅在 feed 本身是 http（本地 feed 实机测试）时放行。
 * - 公钥为空 = 一律拒绝（fail closed）。壳里没内置公钥就不该有更新能力。
 */

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	checkRuntimeCompatibility,
	parseRuntimeManifest,
	selectPayload,
	verifyManifestSignature,
	type RuntimeManifest,
	type RuntimePayload,
	type RuntimePlatform,
	type RuntimeArch,
	type RuntimeErrorCode,
} from "./runtime-manifest.js";
import { extractRuntimeArchive } from "./runtime-store.js";
import { downloadFileResilient } from "./chunked-download.js";

export type RuntimeUpdaterPhase =
	| "disabled"
	| "idle"
	| "checking"
	| "available"
	| "downloading"
	| "staged"
	| "applying"
	| "done"
	| "up-to-date"
	| "error";

export type RuntimeUpdaterErrorCode = RuntimeErrorCode | "network" | "feed" | "permission" | "disk" | "signature";

export type RuntimeUpdaterEvent =
	| { type: "checking" }
	| { type: "available"; version: string }
	| { type: "up-to-date"; version: string | null }
	| { type: "progress"; percent: number; transferred: number; total: number }
	| { type: "staged"; version: string }
	| { type: "applying"; version: string }
	| { type: "done"; version: string }
	| { type: "cancelled" }
	| { type: "error"; message: string; code: RuntimeUpdaterErrorCode };

export interface RuntimePlan {
	version: string;
	protocol: number;
	nativesVersion: string | null;
	archivePath: string;
	payload: RuntimePayload;
}

export interface RuntimeUpdaterOptions {
	runtimeRootDir: string;

	feedUrl: string | null;

	publicKeyPem: string;
	shell: { protocol: number; capability: number; platform: RuntimePlatform; arch: RuntimeArch };

	installedVersion: () => string | null;
	publish: (event: RuntimeUpdaterEvent) => void;
	fetchImpl?: typeof fetch;
	extract?: typeof extractRuntimeArchive;
	log?: (message: string) => void;
}

export interface RuntimeUpdater {
	getPlan(): RuntimePlan | null;
	getManifest(): RuntimeManifest | null;
	check(): Promise<boolean>;
	download(): Promise<boolean>;
	cancel(): boolean;

	apply(applySwitch: (plan: RuntimePlan) => Promise<void>): Promise<boolean>;
}

export class RuntimeUpdateError extends Error {
	constructor(
		readonly code: RuntimeUpdaterErrorCode,
		message: string,
	) {
		super(message);
		this.name = "RuntimeUpdateError";
	}
}

const DOWNLOAD_DIRNAME = "downloads";

function downloadsDir(runtimeRootDir: string): string {
	return join(runtimeRootDir, DOWNLOAD_DIRNAME);
}

export function joinFeed(baseUrl: string, file: string): string {
	return `${baseUrl.replace(/\/+$/, "")}/${file}`;
}

export function isAllowedDownloadUrl(url: string, feedUrl: string | null): boolean {
	let target: URL;
	try {
		target = new URL(url);
	} catch {
		return false;
	}
	if (target.protocol === "https:") return true;
	if (target.protocol !== "http:") return false;
	if (!feedUrl) return false;
	try {
		return new URL(feedUrl).protocol === "http:";
	} catch {
		return false;
	}
}

export function createRuntimeUpdater(options: RuntimeUpdaterOptions): RuntimeUpdater {
	const log = options.log ?? (() => {});
	const fetchImpl = options.fetchImpl ?? ((input: string | URL, init?: RequestInit) => fetch(input, init));
	const extract = options.extract ?? extractRuntimeArchive;
	const base = downloadsDir(options.runtimeRootDir);

	let manifest: RuntimeManifest | null = null;
	let plan: RuntimePlan | null = null;
	let abort: AbortController | null = null;
	let cancelled = false;
	let checkInFlight: Promise<boolean> | null = null;
	let downloadInFlight = false;

	const manifestBase = `runtime-${options.shell.platform}-${options.shell.arch}`;

	const publish = (event: RuntimeUpdaterEvent) => {
		try {
			options.publish(event);
		} catch (error) {
			log(`[runtime] 广播失败：${(error as Error).message}`);
		}
	};

	const fail = (code: RuntimeUpdaterErrorCode, message: string) => {
		log(`[runtime] ${code}: ${message}`);
		publish({ type: "error", code, message });
	};

	const classify = (error: unknown): RuntimeUpdaterErrorCode => {
		if (error instanceof RuntimeUpdateError) return error.code;
		const text = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
		if (/enospc|no space|disk/.test(text)) return "disk";
		if (/eacces|eperm|permission denied/.test(text)) return "permission";
		if (/enotfound|econnrefused|etimedout|econnreset|socket hang up|network|fetch failed/.test(text)) return "network";
		if (/404|403|manifest|signature/.test(text)) return "feed";
		return "manifest";
	};

	const tidyDownloads = () => {
		try {
			if (existsSync(base) && readdirSync(base).length === 0) rmSync(base, { recursive: true, force: true });
		} catch (error) {
			log(`[runtime] 清理 downloads 失败：${(error as Error).message}`);
		}
	};

	const cleanupDownloads = () => {
		try {
			rmSync(base, { recursive: true, force: true });
		} catch (error) {
			log(`[runtime] 清理 downloads 失败：${(error as Error).message}`);
		}
	};

	async function fetchText(url: string, maxAttempts = 3): Promise<string> {
		let lastError: unknown;
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			try {
				const response = await fetchImpl(url, { redirect: "follow" });
				if (!response.ok) {
					const err = new Error(`${url} 返回 HTTP ${response.status}`);
					if ((response.status >= 500 || response.status === 429) && attempt < maxAttempts) {
						lastError = err;
						await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
						continue;
					}
					throw err;
				}
				return await response.text();
			} catch (error) {
				lastError = error;
				if (attempt >= maxAttempts) throw error;
				await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
			}
		}
		throw lastError;
	}

	return {
		getPlan: () => plan,
		getManifest: () => manifest,

		async check() {
			if (!options.feedUrl) {
				fail("feed", "没有配置运行时 feed");
				return false;
			}
			if (!options.publicKeyPem.trim()) {
				fail("signature", "壳里没有内置运行时公钥，拒绝任何更新");
				return false;
			}
			if (checkInFlight) return checkInFlight;
			publish({ type: "checking" });
			const task = (async () => {
				try {
					const [manifestText, sigResult] = await Promise.all([
						fetchText(joinFeed(options.feedUrl!, `${manifestBase}.json`)),
						fetchText(joinFeed(options.feedUrl!, `${manifestBase}.sig`)).then(
							(text) => ({ ok: true as const, value: text.trim() }),
							(error) => ({ ok: false as const, error }),
						),
					]);
					if (!sigResult.ok) {
						const msg = sigResult.error instanceof Error ? sigResult.error.message : String(sigResult.error);
						fail("manifest", `签名文件拿不到：${msg}`);
						return false;
					}
					const signature = sigResult.value;
					if (
						!verifyManifestSignature({ manifestText, signatureBase64: signature, publicKeyPem: options.publicKeyPem })
					) {
						fail("manifest", "运行时清单签名校验失败（可能被篡改或公钥不匹配）");
						return false;
					}
					let parsed: RuntimeManifest | null = null;
					try {
						parsed = parseRuntimeManifest(JSON.parse(manifestText));
					} catch {
						parsed = null;
					}
					if (!parsed) {
						fail("manifest", "运行时清单结构不合规");
						return false;
					}
					const compatibility = checkRuntimeCompatibility(parsed, {
						...options.shell,
						installedVersion: options.installedVersion(),
					});
					if (!compatibility.ok) {
						fail(compatibility.code, compatibility.reason);
						return false;
					}
					if (!isAllowedDownloadUrl(compatibility.core.url, options.feedUrl)) {
						fail("manifest", `载荷地址必须是 https（或与本地 feed 同协议）：${compatibility.core.url}`);
						return false;
					}
					manifest = parsed;
					plan = null;
					publish({ type: "available", version: parsed.version });
					return true;
				} catch (error) {
					fail(classify(error), error instanceof Error ? error.message : String(error));
					return false;
				} finally {
					checkInFlight = null;
				}
			})();
			checkInFlight = task;
			return task;
		},

		async download() {
			if (!manifest) {
				fail("manifest", "还没有可用的清单，先检查更新");
				return false;
			}
			if (downloadInFlight) return false;
			const core = selectPayload(manifest, { ...options.shell, kind: "core" });
			if (!core) {
				fail("unsupported", "清单里没有当前平台/架构的 core 载荷");
				return false;
			}
			downloadInFlight = true;
			cancelled = false;
			abort = new AbortController();
			const archivePath = join(base, `${manifest.version}.tar.zst`);
			const stagingDir = join(base, `${manifest.version}.staging`);
			try {
				mkdirSync(base, { recursive: true });
				rmSync(stagingDir, { recursive: true, force: true });
				let result;
				try {
					result = await downloadFileResilient({
						url: core.url,
						destPath: archivePath,
						expectedSize: core.size,
						hashAlgorithm: "sha256",
						hashEncoding: "hex",
						signal: abort.signal,
						fetchImpl: fetchImpl as typeof fetch,
						onProgress: (p) => {
							publish({
								type: "progress",
								transferred: p.transferred,
								total: p.total,
								percent: p.percent,
							});
						},
					});
				} catch (err) {
					if (err instanceof Error && /^HTTP \d+/.test(err.message)) {
						throw new RuntimeUpdateError("feed", `下载失败：${err.message}`);
					}
					throw err;
				}

				const size = statSync(archivePath).size;
				if (size !== core.size) throw new RuntimeUpdateError("corrupt", `归档大小 ${size} ≠ 清单 ${core.size}`);
				if (result.digest !== core.sha256) throw new RuntimeUpdateError("corrupt", "归档 sha256 与清单不一致");
				publish({ type: "progress", transferred: size, total: size, percent: 100 });

				const extractFn = extract as (opts: {
					archivePath: string;
					targetDir: string;
					expected?: { size: number; sha256: string };
					preverified?: boolean;
				}) => ReturnType<typeof extractRuntimeArchive>;
				const extracted = await extractFn({
					archivePath,
					targetDir: stagingDir,
					expected: { size: core.size, sha256: core.sha256 },
					preverified: extract === extractRuntimeArchive,
				});
				if (!extracted.ok) {
					fail(extracted.code, extracted.reason);
					cleanupDownloads();
					return false;
				}

				const targetDir = join(options.runtimeRootDir, manifest.version);
				if (existsSync(targetDir)) {
					rmSync(stagingDir, { recursive: true, force: true });
				} else {
					renameSync(stagingDir, targetDir);
				}
				rmSync(archivePath, { force: true });
				rmSync(base, { recursive: true, force: true });
				plan = {
					version: manifest.version,
					protocol: manifest.protocol,
					nativesVersion: manifest.nativesVersion,
					archivePath,
					payload: core,
				};
				publish({ type: "staged", version: manifest.version });
				return true;
			} catch (error) {
				const code = cancelled ? "network" : classify(error);
				if (!cancelled) fail(code, error instanceof Error ? error.message : String(error));
				rmSync(archivePath, { force: true });
				rmSync(stagingDir, { recursive: true, force: true });
				tidyDownloads();
				return false;
			} finally {
				downloadInFlight = false;
				abort = null;
				cancelled = false;
			}
		},

		cancel() {
			if (!abort) return false;
			cancelled = true;
			abort.abort();
			publish({ type: "cancelled" });
			return true;
		},

		async apply(applySwitch) {
			if (!plan) {
				fail("manifest", "没有已暂存的运行时");
				return false;
			}
			const target = plan;
			publish({ type: "applying", version: target.version });
			try {
				await applySwitch(target);
				publish({ type: "done", version: target.version });
				return true;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const code: RuntimeUpdaterErrorCode = error instanceof RuntimeUpdateError ? error.code : "health";
				fail(code, message);
				return false;
			}
		},
	};
}
