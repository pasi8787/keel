import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as tar from "tar";
import { checkArchiveEntryPath, checkArchiveEntryType } from "./runtime-manifest.js";

export const RUNTIME_POINTER_SCHEMA_VERSION = 1;

export const RUNTIME_DIRNAME = "runtime";

export const RUNTIME_POINTER_FILENAME = "current.json";

export const RUNTIME_ENTRY_PARTS = ["dist", "server", "index.js"] as const;

const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

export type RuntimeFallbackReason =
	"no-pointer" | "bad-pointer" | "missing-dir" | "missing-entry" | "protocol-mismatch" | "quarantine-unusable";

export interface RuntimePointer {
	schemaVersion: number;
	version: string;
	nativesVersion: string | null;

	protocol: number | null;
	lastGoodVersion: string | null;
	consecutiveFailures: number;
	installedAt: string | null;
}

export interface ResolvedRuntime {
	source: "runtime" | "bundled";

	root: string;

	entry: string;
	version: string | null;
	protocol: number | null;

	reason: RuntimeFallbackReason | null;
}

export interface ResolveRuntimeOptions {
	runtimeRootDir: string;

	bundledRoot: string;

	bundledProtocol?: number | null;

	exists?: (path: string) => boolean;
	readFile?: (path: string) => string;
}

export function runtimePointerPath(runtimeRootDir: string): string {
	return join(runtimeRootDir, RUNTIME_POINTER_FILENAME);
}

export function runtimeVersionDir(runtimeRootDir: string, version: string): string {
	return join(runtimeRootDir, version);
}

export function runtimeEntryPath(root: string): string {
	return join(root, ...RUNTIME_ENTRY_PARTS);
}

export function isSafeRuntimeVersion(value: unknown): value is string {
	return typeof value === "string" && SAFE_VERSION.test(value);
}

export function parseRuntimePointer(raw: unknown): RuntimePointer | null {
	if (typeof raw !== "object" || raw === null) return null;
	const value = raw as Record<string, unknown>;
	if (value.schemaVersion !== RUNTIME_POINTER_SCHEMA_VERSION) return null;
	if (!isSafeRuntimeVersion(value.version)) return null;
	const lastGoodVersion = isSafeRuntimeVersion(value.lastGoodVersion) ? value.lastGoodVersion : null;
	if (value.lastGoodVersion !== undefined && value.lastGoodVersion !== null && lastGoodVersion === null) return null;
	const protocol =
		typeof value.protocol === "number" && Number.isInteger(value.protocol) && value.protocol > 0
			? value.protocol
			: null;
	const consecutiveFailures =
		typeof value.consecutiveFailures === "number" &&
		Number.isInteger(value.consecutiveFailures) &&
		value.consecutiveFailures > 0
			? value.consecutiveFailures
			: 0;
	return {
		schemaVersion: RUNTIME_POINTER_SCHEMA_VERSION,
		version: value.version,
		nativesVersion: isSafeRuntimeVersion(value.nativesVersion) ? value.nativesVersion : null,
		protocol,
		lastGoodVersion,
		consecutiveFailures,
		installedAt: typeof value.installedAt === "string" ? value.installedAt : null,
	};
}

function readPointer(
	path: string,
	readFile: (p: string) => string,
): { pointer: RuntimePointer | null; reason: "no-pointer" | "bad-pointer" | null } {
	let text: string;
	try {
		text = readFile(path);
	} catch {
		return { pointer: null, reason: "no-pointer" };
	}
	try {
		const pointer = parseRuntimePointer(JSON.parse(text));
		return pointer ? { pointer, reason: null } : { pointer: null, reason: "bad-pointer" };
	} catch {
		return { pointer: null, reason: "bad-pointer" };
	}
}

export function readRuntimeProtocolVersion(root: string, readFile: (p: string) => string): number | null {
	let text: string;
	try {
		text = readFile(join(root, "dist", "shared", "protocol-version.js"));
	} catch {
		return null;
	}
	const match = /PROTOCOL_VERSION\s*=\s*(\d+)/.exec(text);
	if (!match?.[1]) return null;
	const value = Number(match[1]);
	return Number.isInteger(value) && value > 0 ? value : null;
}

function candidatesFor(pointer: RuntimePointer): string[] {
	const list: string[] = [];
	const push = (version: string | null) => {
		if (!version || list.includes(version)) return;
		list.push(version);
	};
	if (pointer.consecutiveFailures >= 2) {
		push(pointer.lastGoodVersion);
	} else {
		push(pointer.version);
		push(pointer.lastGoodVersion);
	}
	return list;
}

export function resolveRuntime(options: ResolveRuntimeOptions): ResolvedRuntime {
	const { runtimeRootDir, bundledRoot } = options;
	const bundled: ResolvedRuntime = {
		source: "bundled",
		root: bundledRoot,
		entry: runtimeEntryPath(bundledRoot),
		version: null,
		protocol: options.bundledProtocol ?? null,
		reason: null,
	};
	const exists = options.exists ?? existsSync;
	const readFile = options.readFile ?? ((p: string) => readFileSync(p, "utf8"));
	const { pointer, reason } = readPointer(runtimePointerPath(runtimeRootDir), readFile);
	if (!pointer) return { ...bundled, reason: reason ?? "no-pointer" };

	const quarantined = pointer.consecutiveFailures >= 2;
	let failure: RuntimeFallbackReason = quarantined ? "quarantine-unusable" : "missing-dir";
	for (const version of candidatesFor(pointer)) {
		const root = runtimeVersionDir(runtimeRootDir, version);
		if (!exists(root)) {
			failure = quarantined && version === pointer.lastGoodVersion ? "quarantine-unusable" : "missing-dir";
			continue;
		}
		if (!exists(runtimeEntryPath(root))) {
			failure = "missing-entry";
			continue;
		}

		const protocol =
			(version === pointer.version ? pointer.protocol : null) ?? readRuntimeProtocolVersion(root, readFile);
		if (options.bundledProtocol != null && protocol != null && protocol !== options.bundledProtocol) {
			failure = "protocol-mismatch";
			continue;
		}
		return {
			source: "runtime",
			root,
			entry: runtimeEntryPath(root),
			version,
			protocol,
			reason: null,
		};
	}
	return { ...bundled, reason: failure };
}

export function describeResolvedRuntime(resolved: ResolvedRuntime): string {
	const version = resolved.version ?? "-";
	const reason = resolved.reason ? ` reason=${resolved.reason}` : "";
	return `source=${resolved.source} version=${version}${reason} entry=${resolved.entry}`;
}

export async function readBundledProtocolVersion(distDir: string): Promise<number | null> {
	const file = join(distDir, "shared", "protocol-version.js");
	let stamp: number;
	try {
		stamp = statSync(file).mtimeMs;
	} catch {
		return null;
	}
	try {
		const mod = (await import(`${pathToFileURL(file).href}?v=${stamp}`)) as { PROTOCOL_VERSION?: unknown };
		const value = mod.PROTOCOL_VERSION;
		return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
	} catch {
		return null;
	}
}

export type ExtractResult = { ok: true; files: number } | { ok: false; code: "corrupt" | "busy"; reason: string };

async function sha256File(path: string): Promise<string> {
	return await new Promise((resolve, reject) => {
		const hash = createHash("sha256");
		createReadStream(path)
			.on("error", reject)
			.on("data", (chunk) => hash.update(chunk))
			.on("end", () => resolve(hash.digest("hex")));
	});
}

export async function extractRuntimeArchive(options: {
	archivePath: string;
	targetDir: string;
	expected?: { size: number; sha256: string };
	preverified?: boolean;
}): Promise<ExtractResult> {
	const { archivePath, targetDir, expected, preverified } = options;
	let size: number;
	try {
		size = statSync(archivePath).size;
	} catch {
		return { ok: false, code: "corrupt", reason: `归档不存在：${archivePath}` };
	}
	if (expected && !preverified) {
		if (size !== expected.size)
			return { ok: false, code: "corrupt", reason: `归档大小 ${size} ≠ 清单 ${expected.size}` };
		const digest = await sha256File(archivePath);
		if (digest !== expected.sha256) return { ok: false, code: "corrupt", reason: "归档 sha256 与清单不一致" };
	} else if (expected && size !== expected.size) {
		return { ok: false, code: "corrupt", reason: `归档大小 ${size} ≠ 清单 ${expected.size}` };
	}
	if (existsSync(targetDir) && readdirSync(targetDir).length > 0) {
		return { ok: false, code: "busy", reason: `目标目录已存在且非空：${targetDir}` };
	}
	mkdirSync(targetDir, { recursive: true });
	let files = 0;

	const violations: string[] = [];
	try {
		// tar@8 natively streams zstd decompression directly into targetDir without intermediate .tar disk I/O
		await tar.x({
			file: archivePath,
			cwd: targetDir,
			filter: (entryPath, entry) => {
				const pathVerdict = checkArchiveEntryPath(entryPath);
				if (!pathVerdict.ok) {
					violations.push(pathVerdict.reason);
					return false;
				}
				const entryType = (entry as { type?: string }).type;
				const typeVerdict = checkArchiveEntryType(entryType, entryPath);
				if (!typeVerdict.ok) {
					violations.push(typeVerdict.reason);
					return false;
				}
				if (entryType === "File") files += 1;
				return true;
			},
		});
	} catch (error) {
		rmSync(targetDir, { recursive: true, force: true });
		return { ok: false, code: "corrupt", reason: (error as Error).message };
	}
	if (violations.length > 0) {
		rmSync(targetDir, { recursive: true, force: true });
		return { ok: false, code: "corrupt", reason: `归档条目不合规（${violations.length} 条）：${violations[0]}` };
	}
	return { ok: true, files };
}

export function readRuntimePointer(
	runtimeRootDir: string,
	readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): RuntimePointer | null {
	return readPointer(runtimePointerPath(runtimeRootDir), readFile).pointer;
}

export async function writeRuntimePointerAtomic(
	runtimeRootDir: string,
	pointer: RuntimePointer,
	options: { attempts?: number; delayMs?: number } = {},
): Promise<void> {
	const fsPromises = await import("node:fs/promises");
	const target = runtimePointerPath(runtimeRootDir);
	const temp = `${target}.tmp`;
	await fsPromises.mkdir(runtimeRootDir, { recursive: true });
	await fsPromises.writeFile(temp, `${JSON.stringify(pointer, null, "\t")}\n`, "utf8");
	const attempts = Math.max(1, options.attempts ?? 6);
	const delayMs = Math.max(0, options.delayMs ?? 120);
	for (let attempt = 1; ; attempt += 1) {
		try {
			await fsPromises.rename(temp, target);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
			if (!retryable || attempt >= attempts) {
				await fsPromises.rm(temp, { force: true });
				throw error;
			}
			await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
		}
	}
}

export function buildSwitchedPointer(
	previous: RuntimePointer | null,
	next: { version: string; protocol: number | null; nativesVersion?: string | null },
	now: string = new Date().toISOString(),
): RuntimePointer {
	const lastGood =
		previous && previous.version !== next.version && isSafeRuntimeVersion(previous.version)
			? previous.version
			: (previous?.lastGoodVersion ?? null);
	return {
		schemaVersion: RUNTIME_POINTER_SCHEMA_VERSION,
		version: next.version,
		nativesVersion: next.nativesVersion ?? previous?.nativesVersion ?? null,
		protocol: next.protocol ?? previous?.protocol ?? null,
		lastGoodVersion: lastGood === next.version ? null : lastGood,
		consecutiveFailures: 0,
		installedAt: now,
	};
}

export function buildRollbackPointer(
	pointer: RuntimePointer,
	now: string = new Date().toISOString(),
): RuntimePointer | null {
	if (!pointer.lastGoodVersion || !isSafeRuntimeVersion(pointer.lastGoodVersion)) return null;
	return {
		schemaVersion: RUNTIME_POINTER_SCHEMA_VERSION,
		version: pointer.lastGoodVersion,
		nativesVersion: pointer.nativesVersion,
		protocol: pointer.protocol,
		lastGoodVersion: null,
		consecutiveFailures: 0,
		installedAt: now,
	};
}

export function buildFailurePointer(pointer: RuntimePointer): RuntimePointer {
	return { ...pointer, consecutiveFailures: Math.max(0, pointer.consecutiveFailures) + 1 };
}
