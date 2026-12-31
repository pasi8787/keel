import { execFile, spawn } from "node:child_process";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
// @ts-expect-error js-yaml has no bundled type declarations in devDependencies
import yaml from "js-yaml";
import { downloadFileResilient } from "./chunked-download.js";
import { normalizeVersion, type UpdaterAdapter } from "./updater.js";

export const MAC_QUIT_INSTALL_WAIT_SECONDS = 120;
export const MAC_QUIT_INSTALL_POLL_SECONDS = 0.5;
export const DEFAULT_MAC_UPDATE_REPO = "xing-shuyin/keel";
export const DEFAULT_DESKTOP_FEED_URL = `https://github.com/${DEFAULT_MAC_UPDATE_REPO}/releases/download/desktop-latest`;

export interface MacFeedFile {
	url: string;
	sha512: string;
	size?: number;
}

export interface MacLatestFeedInfo {
	version: string;
	file: MacFeedFile;
	releaseNotes: string | null;
}

export interface MacSelfUpdaterOptions {
	currentVersion: string;

	feedBaseUrl?: string | null;

	defaultFeedUrl?: string | null;

	mirrorFeedUrls?: string[];

	githubRepo?: string;

	execPath?: string;

	arch?: string;

	pid?: number;

	quitApp: () => void;

	log?: (message: string) => void;
}

export function resolveMacAppBundlePath(execPath: string): string | null {
	if (!execPath || typeof execPath !== "string") return null;
	let current = resolve(execPath);
	for (let i = 0; i < 8; i++) {
		if (current.endsWith(".app")) {
			return current;
		}
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return null;
}

export function validateMacSelfUpdateTarget(appPath: string): void {
	if (!appPath || !appPath.endsWith(".app")) {
		throw new Error("当前未从 .app 应用包运行，无法原地更新");
	}
	if (appPath.includes("/AppTranslocation/")) {
		throw new Error("permission denied: 应用处于 macOS App Translocation 隔离路径，请先拖入「应用程序」目录后再更新");
	}
	const parentDir = dirname(appPath);
	try {
		accessSync(parentDir, constants.W_OK);
		accessSync(appPath, constants.W_OK);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		throw new Error(`permission denied: 没有替换 ${appPath} 的写权限（${msg}）`);
	}
}

export function escapeShSingleQuoted(value: string): string {
	return value.replace(/'/g, "'\\''");
}

export function parseLatestMacYml(raw: string, arch: string = process.arch): MacLatestFeedInfo {
	const parsed = yaml.load(raw) as Record<string, unknown> | null;
	if (!parsed || typeof parsed !== "object") {
		throw new Error("latest-mac.yml 解析失败：内容为空或格式无效");
	}
	const version = normalizeVersion(parsed.version);
	if (!version) {
		throw new Error("latest-mac.yml 缺少有效的 version 字段");
	}
	const candidates: MacFeedFile[] = [];
	if (Array.isArray(parsed.files)) {
		for (const item of parsed.files) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const url = typeof rec.url === "string" ? rec.url.trim() : "";
			const sha512 = typeof rec.sha512 === "string" ? rec.sha512.trim() : "";
			const size = typeof rec.size === "number" && Number.isFinite(rec.size) ? rec.size : undefined;
			if (url && sha512) candidates.push({ url, sha512, size });
		}
	}
	if (typeof parsed.path === "string" && typeof parsed.sha512 === "string") {
		candidates.push({ url: parsed.path.trim(), sha512: parsed.sha512.trim() });
	}
	const zips = candidates.filter((f) => f.url.toLowerCase().endsWith(".zip"));
	if (zips.length === 0) {
		throw new Error("latest-mac.yml 中未找到可用于自动更新的 .zip 产物");
	}
	const normalizedArch = arch === "arm64" ? "arm64" : "x64";
	const oppositeArch = normalizedArch === "arm64" ? "x64" : "arm64";
	const exact = zips.find((f) => f.url.includes(`-${normalizedArch}-`) || f.url.includes(`-${normalizedArch}.`));
	const fallback = zips.find((f) => !f.url.includes(`-${oppositeArch}-`) && !f.url.includes(`-${oppositeArch}.`));
	const chosen = exact ?? fallback ?? zips[0]!;
	const releaseNotes = typeof parsed.releaseNotes === "string" ? parsed.releaseNotes : null;
	return { version, file: chosen, releaseNotes };
}

export function compareSemver(a: string, b: string): number {
	const na = normalizeVersion(a);
	const nb = normalizeVersion(b);
	if (!na || !nb) return (na ?? a).localeCompare(nb ?? b);
	const [mainA, preA = ""] = na.split("-", 2);
	const [mainB, preB = ""] = nb.split("-", 2);
	const partsA = mainA!.split(".").map((n) => Number.parseInt(n, 10) || 0);
	const partsB = mainB!.split(".").map((n) => Number.parseInt(n, 10) || 0);
	const len = Math.max(partsA.length, partsB.length);
	for (let i = 0; i < len; i++) {
		const va = partsA[i] ?? 0;
		const vb = partsB[i] ?? 0;
		if (va !== vb) return va > vb ? 1 : -1;
	}
	if (preA === preB) return 0;
	if (!preA) return 1;
	if (!preB) return -1;
	return preA > preB ? 1 : -1;
}

export function buildMacQuitInstallScript(options: {
	appPath: string;
	stagedAppPath: string;
	cleanupDir: string;
	appPid: number;
}): string {
	if (!Number.isInteger(options.appPid) || options.appPid <= 0) {
		throw new Error("invalid app pid");
	}
	const target = escapeShSingleQuoted(options.appPath);
	const staged = escapeShSingleQuoted(options.stagedAppPath);
	const cleanup = escapeShSingleQuoted(options.cleanupDir);
	const backup = escapeShSingleQuoted(`${options.appPath}.bak.${options.appPid}`);
	const maxLoops = Math.ceil(MAC_QUIT_INSTALL_WAIT_SECONDS / MAC_QUIT_INSTALL_POLL_SECONDS);
	return [
		"#!/bin/sh",
		"# pi-web-ui: wait for app exit, swap .app bundle atomically, and relaunch.",
		`APP_PID=${options.appPid}`,
		`TARGET='${target}'`,
		`STAGED='${staged}'`,
		`BACKUP='${backup}'`,
		`CLEANUP='${cleanup}'`,
		`i=0`,
		`while kill -0 "$APP_PID" 2>/dev/null; do`,
		`  i=$((i + 1))`,
		`  if [ "$i" -ge ${maxLoops} ]; then`,
		`    break`,
		`  fi`,
		`  sleep ${MAC_QUIT_INSTALL_POLL_SECONDS}`,
		`done`,
		`if [ -e "$TARGET" ]; then`,
		`  rm -rf "$BACKUP" 2>/dev/null || true`,
		`  mv "$TARGET" "$BACKUP" || exit 1`,
		`fi`,
		`if ! mv "$STAGED" "$TARGET"; then`,
		`  if [ -e "$BACKUP" ] && [ ! -e "$TARGET" ]; then`,
		`    mv "$BACKUP" "$TARGET" 2>/dev/null || true`,
		`  fi`,
		`  exit 1`,
		`fi`,
		`rm -rf "$BACKUP" "$CLEANUP" 2>/dev/null || true`,
		`xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true`,
		`open -n "$TARGET" || true`,
		`rm -f "$0" 2>/dev/null || true`,
		"",
	].join("\n");
}

export function hasAppleDeveloperSignature(appPath: string): Promise<boolean> {
	return new Promise((resolveDone) => {
		execFile("codesign", ["-dvv", appPath], { timeout: 5000 }, (err, stdout, stderr) => {
			if (err) {
				resolveDone(false);
				return;
			}
			const combined = `${stdout ?? ""}\n${stderr ?? ""}`;
			resolveDone(/Authority=Developer ID Application:/i.test(combined));
		});
	});
}

export function readGithubRepoFromAppUpdate(resourcesPath: string | undefined): string {
	if (!resourcesPath) return DEFAULT_MAC_UPDATE_REPO;
	const ymlPath = join(resourcesPath, "app-update.yml");
	if (!existsSync(ymlPath)) return DEFAULT_MAC_UPDATE_REPO;
	try {
		const raw = yaml.load(readFileSync(ymlPath, "utf8")) as Record<string, unknown> | null;
		if (raw && typeof raw.owner === "string" && typeof raw.repo === "string") {
			return `${raw.owner.trim()}/${raw.repo.trim()}`;
		}
		if (raw && typeof raw.url === "string") {
			const match = raw.url.trim().match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/releases\//i);
			if (match?.[1]) return match[1];
		}
	} catch {}
	return DEFAULT_MAC_UPDATE_REPO;
}

export function readFeedUrlFromAppUpdate(resourcesPath: string | undefined): string | null {
	if (!resourcesPath) return null;
	const ymlPath = join(resourcesPath, "app-update.yml");
	if (!existsSync(ymlPath)) return null;
	try {
		const raw = yaml.load(readFileSync(ymlPath, "utf8")) as Record<string, unknown> | null;
		if (!raw || typeof raw !== "object") return null;
		if (typeof raw.url === "string" && raw.url.trim()) {
			return raw.url.trim().replace(/\/+$/, "");
		}
		if (typeof raw.owner === "string" && typeof raw.repo === "string" && raw.owner.trim() && raw.repo.trim()) {
			return `https://github.com/${raw.owner.trim()}/${raw.repo.trim()}/releases/latest/download`;
		}
	} catch {}
	return null;
}

function joinFeedUrl(base: string, relativeOrAbsolute: string): string {
	if (/^https?:\/\//i.test(relativeOrAbsolute)) return relativeOrAbsolute;
	const cleanBase = base.replace(/\/+$/, "");
	const cleanPath = relativeOrAbsolute.replace(/^\/+/, "");
	return `${cleanBase}/${cleanPath}`;
}

function runDittoExtract(zipPath: string, extractDir: string): Promise<void> {
	return new Promise((resolveDone, reject) => {
		const child = spawn("/usr/bin/ditto", ["-xk", zipPath, extractDir], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < 2000) stderr += chunk.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolveDone();
			else reject(new Error(`ditto 解压失败 (exit ${code}): ${stderr.trim() || "unknown"}`));
		});
	});
}

function findExtractedApp(extractDir: string, preferredName: string): string | null {
	const entries = readdirSync(extractDir, { withFileTypes: true });
	const apps = entries.filter((e) => e.isDirectory() && e.name.endsWith(".app"));
	if (apps.length === 0) return null;
	const exact = apps.find((e) => e.name === preferredName);
	return join(extractDir, (exact ?? apps[0]!).name);
}

export function createMacSelfUpdaterAdapter(options: MacSelfUpdaterOptions): UpdaterAdapter {
	const log = options.log ?? (() => {});
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	const emit = (event: string, payload?: unknown) => {
		for (const fn of listeners.get(event) ?? []) {
			try {
				fn(payload);
			} catch (err) {
				log(`[mac-updater] listener error (${event}): ${(err as Error).message}`);
			}
		}
	};

	const githubRepo = options.githubRepo || DEFAULT_MAC_UPDATE_REPO;
	const explicitFeed = (options.feedBaseUrl ?? "").trim().replace(/\/+$/, "");
	const defaultFeed = (options.defaultFeedUrl ?? "").trim().replace(/\/+$/, "");
	const feedBase = explicitFeed || defaultFeed || `https://github.com/${githubRepo}/releases/download/desktop-latest`;
	const envMirrors = (process.env.PI_DESKTOP_UPDATE_MIRRORS ?? "")
		.split(",")
		.map((s) => s.trim().replace(/\/+$/, ""))
		.filter(Boolean);
	const mirrorBases = (options.mirrorFeedUrls ?? envMirrors).filter((m) => m !== feedBase);
	const feedCandidates = explicitFeed ? [feedBase] : [feedBase, ...mirrorBases];

	let activeFeedBase = feedBase;
	let cachedEtag: string | null = null;
	let cachedFeed: MacLatestFeedInfo | null = null;
	let latestFeed: MacLatestFeedInfo | null = null;
	let stagedAppPath: string | null = null;
	let stagingDir: string | null = null;
	let activeAbort: AbortController | null = null;

	const cleanupStaging = () => {
		if (stagingDir) {
			try {
				rmSync(stagingDir, { recursive: true, force: true });
			} catch {}
		}
		stagingDir = null;
		stagedAppPath = null;
	};

	const adapter: UpdaterAdapter = {
		autoDownload: false,
		autoInstallOnAppQuit: false,
		fullChangelog: false,
		on(event, listener) {
			let set = listeners.get(event);
			if (!set) {
				set = new Set();
				listeners.set(event, set);
			}
			set.add(listener);
			return adapter;
		},
		async checkForUpdates() {
			emit("checking-for-update");
			try {
				let info: MacLatestFeedInfo | null = null;
				const checkOne = async (
					base: string,
					signal?: AbortSignal,
				): Promise<{ base: string; info: MacLatestFeedInfo; etag: string | null }> => {
					const feedUrl = joinFeedUrl(base, "latest-mac.yml");
					const headers: Record<string, string> = {};
					if (cachedEtag && cachedFeed && base === activeFeedBase) {
						headers["if-none-match"] = cachedEtag;
					}
					const res = await fetch(feedUrl, {
						signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
						headers,
					});
					if (res.status === 304 && cachedFeed) {
						return { base, info: cachedFeed, etag: cachedEtag };
					}
					if (!res.ok) {
						throw new Error(`HttpError: ${res.status} fetching ${feedUrl}`);
					}
					const ymlText = await res.text();
					const parsed = parseLatestMacYml(ymlText, options.arch ?? process.arch);
					return { base, info: parsed, etag: res.headers.get("etag") };
				};

				if (feedCandidates.length === 1) {
					const winner = await checkOne(feedCandidates[0]!);
					activeFeedBase = winner.base;
					cachedEtag = winner.etag;
					cachedFeed = winner.info;
					info = winner.info;
				} else {
					const controllers = feedCandidates.map(() => new AbortController());
					let settled = false;
					try {
						const winner = await Promise.any(
							feedCandidates.map(async (base, index) => {
								if (index > 0) {
									await new Promise<void>((resolveDelay) => {
										const t = setTimeout(resolveDelay, 80);
										controllers[index]!.signal.addEventListener(
											"abort",
											() => {
												clearTimeout(t);
												resolveDelay();
											},
											{ once: true },
										);
									});
								}
								if (settled || controllers[index]!.signal.aborted) throw new Error("aborted");
								try {
									return await checkOne(base, controllers[index]!.signal);
								} catch (err) {
									log(`[mac-updater] check failed on ${base}: ${(err as Error).message}`);
									throw err;
								}
							}),
						);
						settled = true;
						for (const c of controllers) c.abort();
						activeFeedBase = winner.base;
						cachedEtag = winner.etag;
						cachedFeed = winner.info;
						info = winner.info;
					} catch (aggregate) {
						settled = true;
						for (const c of controllers) c.abort();
						const errors = aggregate instanceof AggregateError ? aggregate.errors : [aggregate];
						throw errors[0] ?? new Error("未能获取 latest-mac.yml");
					}
				}
				if (!info) {
					throw new Error("未能获取 latest-mac.yml");
				}
				latestFeed = info;
				if (compareSemver(info.version, options.currentVersion) > 0) {
					emit("update-available", {
						version: info.version,
						releaseNotes: info.releaseNotes,
					});
					if (adapter.autoDownload) {
						await adapter.downloadUpdate();
					}
					return { updateInfo: info };
				}
				emit("update-not-available", { version: options.currentVersion });
				return null;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				emit("error", error instanceof Error ? error : new Error(message));
				throw error;
			}
		},
		async downloadUpdate(cancelToken?: unknown) {
			if (!latestFeed) {
				throw new Error("请先检查更新后再下载");
			}
			const execPath = options.execPath ?? process.execPath;
			const appPath = resolveMacAppBundlePath(execPath);
			if (!appPath) {
				throw new Error("无法定位当前 .app 安装包路径");
			}
			validateMacSelfUpdateTarget(appPath);

			cleanupStaging();
			const workDir = join(tmpdir(), `keel-mac-update-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
			const extractDir = join(workDir, "extracted");
			mkdirSync(extractDir, { recursive: true });
			stagingDir = workDir;

			const downloadBases = [activeFeedBase, ...feedCandidates.filter((b) => b !== activeFeedBase)];
			const zipPath = join(workDir, "update.zip");
			const controller = new AbortController();
			activeAbort = controller;

			const tokenObj = cancelToken as { onCancel?: (cb: () => void) => void; aborted?: boolean } | undefined;
			if (tokenObj?.aborted) controller.abort();
			if (typeof tokenObj?.onCancel === "function") {
				tokenObj.onCancel(() => controller.abort());
			}

			try {
				let downloadedDigest: string | null = null;
				let lastDownloadErr: unknown = null;
				for (const base of downloadBases) {
					const zipUrl = joinFeedUrl(base, latestFeed.file.url);
					try {
						const res = await downloadFileResilient({
							url: zipUrl,
							destPath: zipPath,
							expectedSize: latestFeed.file.size,
							hashAlgorithm: "sha512",
							hashEncoding: "base64",
							signal: controller.signal,
							onProgress: (p) => {
								emit("download-progress", {
									percent: p.percent,
									transferred: p.transferred,
									total: p.total,
									bytesPerSecond: p.bytesPerSecond,
								});
							},
						});
						downloadedDigest = res.digest;
						activeFeedBase = base;
						lastDownloadErr = null;
						break;
					} catch (err) {
						if (controller.signal.aborted) throw err;
						lastDownloadErr = err;
						log(`[mac-updater] download failed on ${base}: ${(err as Error).message}`);
					}
				}
				if (lastDownloadErr) throw lastDownloadErr;

				if (downloadedDigest !== latestFeed.file.sha512) {
					throw new Error(`更新包 sha512 校验失败（期望 ${latestFeed.file.sha512}，实际 ${downloadedDigest}）`);
				}

				await runDittoExtract(zipPath, extractDir);
				const extractedApp = findExtractedApp(extractDir, basename(appPath));
				if (!extractedApp) {
					throw new Error("更新包解压后未找到 .app 应用目录");
				}
				const macosDir = join(extractedApp, "Contents", "MacOS");
				if (!existsSync(macosDir)) {
					throw new Error("更新包 .app 结构不完整（缺少 Contents/MacOS）");
				}

				stagedAppPath = extractedApp;
				emit("update-downloaded", { version: latestFeed.version });
				return [extractedApp];
			} catch (error) {
				cleanupStaging();
				if (controller.signal.aborted) {
					emit("update-cancelled");
					throw new Error("下载已取消");
				}
				const err = error instanceof Error ? error : new Error(String(error));
				emit("error", err);
				throw err;
			} finally {
				if (activeAbort === controller) activeAbort = null;
			}
		},
		quitAndInstall() {
			if (!stagedAppPath || !stagingDir) {
				throw new Error("更新包尚未就绪");
			}
			const execPath = options.execPath ?? process.execPath;
			const appPath = resolveMacAppBundlePath(execPath);
			if (!appPath) {
				throw new Error("无法定位当前 .app 安装包路径");
			}
			validateMacSelfUpdateTarget(appPath);
			const scriptPath = join(tmpdir(), `keel-mac-swap-${Date.now()}.sh`);
			const script = buildMacQuitInstallScript({
				appPath,
				stagedAppPath,
				cleanupDir: stagingDir,
				appPid: options.pid ?? process.pid,
			});
			writeFileSync(scriptPath, script, { mode: 0o700 });
			const child = spawn("/bin/sh", [scriptPath], {
				detached: true,
				stdio: "ignore",
			});
			child.unref();

			stagingDir = null;
			stagedAppPath = null;
			options.quitApp();
		},
	};

	return adapter;
}

export function createMacCancelToken(): {
	token: { aborted: boolean; onCancel: (cb: () => void) => void; cancel: () => void };
} {
	const callbacks = new Set<() => void>();
	const token = {
		aborted: false,
		onCancel(cb: () => void) {
			if (token.aborted) cb();
			else callbacks.add(cb);
		},
		cancel() {
			if (token.aborted) return;
			token.aborted = true;
			for (const cb of callbacks) cb();
			callbacks.clear();
		},
	};
	return { token };
}
