import { createHash, timingSafeEqual } from "node:crypto";
import { compareVersions as compareLoose, parseSemver } from "./version-compare.mjs";
import { createWriteStream, existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const DEFAULT_SELF_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export const PACKAGE_NAME = "keel-agent";
export const OFFICIAL_REGISTRY = "https://registry.npmjs.org/";
export const DOWNLOAD_REGISTRIES = [
	"https://registry.npmmirror.com/",
	"https://mirrors.cloud.tencent.com/npm/",
	"https://repo.huaweicloud.com/repository/npm/",
	OFFICIAL_REGISTRY,
];
const MAX_METADATA_BYTES = 10 * 1024 * 1024;
const MAX_TARBALL_BYTES = 512 * 1024 * 1024;
const METADATA_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const STALL_TIMEOUT_MS = 15_000;
const NPM_TIMEOUT_MS = 10 * 60_000;
const VERSION_PATTERN =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export class CliUpgradeError extends Error {
	constructor(message) {
		super(message);
		this.name = "CliUpgradeError";
	}
}

export function parseUpgradeArgs(argv) {
	let dryRun = false;
	let version = null;
	let help = false;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--help" || arg === "-h") help = true;
		else if (arg === "--dry-run") dryRun = true;
		else if (arg === "--version" || arg.startsWith("--version=")) {
			if (version !== null) throw new CliUpgradeError("Option --version may only be specified once");
			version = arg === "--version" ? argv[++index] : arg.slice("--version=".length);
			if (!version) throw new CliUpgradeError("Option --version requires a version such as 0.127.1");
		} else if (arg.startsWith("-")) {
			throw new CliUpgradeError(`Unknown upgrade option: ${arg}`);
		} else {
			throw new CliUpgradeError(`Unexpected upgrade argument: ${arg}`);
		}
	}
	if (version !== null) {
		version = version.replace(/^v/, "");
		if (!VERSION_PATTERN.test(version)) throw new CliUpgradeError(`Invalid version: ${version}`);
	}
	return { dryRun, version, help };
}

export function normalizeRegistry(value) {
	let url;
	try {
		url = new URL(String(value ?? "").trim());
	} catch {
		throw new CliUpgradeError("npm returned an invalid registry URL");
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new CliUpgradeError("The npm registry must use HTTP or HTTPS");
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new CliUpgradeError("The npm registry URL must not contain credentials, a query, or a fragment");
	}
	return url.href.endsWith("/") ? url.href : `${url.href}/`;
}

export function registryChain(configured) {
	const result = [];
	for (const value of [configured, ...DOWNLOAD_REGISTRIES]) {
		if (!value) continue;
		const registry = normalizeRegistry(value);
		if (!result.includes(registry)) result.push(registry);
	}
	return result;
}

export function tarballUrlFor(registry, officialTarball) {
	const official = new URL(officialTarball);
	if (official.protocol !== "https:" || official.hostname !== "registry.npmjs.org") {
		throw new CliUpgradeError("Official npm metadata contains an untrusted tarball URL");
	}
	return new URL(official.pathname.replace(/^\//, ""), registry).href;
}

export function npmCliCandidates(nodePath = process.execPath, npmExecPath = process.env.npm_execpath) {
	const candidates = [];
	if (npmExecPath?.endsWith(".js")) candidates.push(npmExecPath);
	candidates.push(
		join(dirname(nodePath), "node_modules/npm/bin/npm-cli.js"),
		join(dirname(nodePath), "../lib/node_modules/npm/bin/npm-cli.js"),
	);
	return candidates;
}

export function resolveNpmCli(nodePath, exists, npmExecPath) {
	const path = npmCliCandidates(nodePath, npmExecPath).find((candidate) => exists(candidate));
	if (!path) throw new CliUpgradeError("Cannot find npm beside Node; install Node with npm and retry");
	return path;
}

export async function assertUpgradeDirectory(cwd) {
	let info;
	try {
		info = await stat(join(cwd, "package.json"));
	} catch {
		throw new CliUpgradeError(
			`Refusing to upgrade from ${cwd}: package.json is missing. Run keel upgrade from a project directory.`,
		);
	}
	if (!info.isFile()) throw new CliUpgradeError(`Refusing to upgrade from ${cwd}: package.json is not a file`);
}

export function compareVersions(left, right) {
	for (const value of [left, right]) {
		if (!parseSemver(value)) throw new CliUpgradeError(`Invalid semantic version: ${value}`);
	}
	return compareLoose(left, right);
}

async function fetchMetadataOnce(requestedVersion, fetchImpl, timeoutMs) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const suffix = requestedVersion ? encodeURIComponent(requestedVersion) : "latest";
		const url = `${OFFICIAL_REGISTRY}${PACKAGE_NAME}/${suffix}`;
		const response = await fetchImpl(url, {
			signal: controller.signal,
			redirect: "error",
			headers: { accept: "application/json", "user-agent": "keel-cli-upgrade/1" },
		});
		if (!response.ok) {
			const error = new CliUpgradeError(
				requestedVersion
					? `Official npm registry does not provide ${PACKAGE_NAME}@${requestedVersion} (HTTP ${response.status})`
					: `Official npm registry lookup failed (HTTP ${response.status})`,
			);
			error.retryable = response.status >= 500 || response.status === 429;
			throw error;
		}
		const raw = await response.text();
		if (Buffer.byteLength(raw) > MAX_METADATA_BYTES) throw new CliUpgradeError("Official npm metadata is too large");
		const metadata = JSON.parse(raw);
		if (metadata?.name !== PACKAGE_NAME || !VERSION_PATTERN.test(metadata?.version ?? "")) {
			throw new CliUpgradeError("Official npm metadata has an invalid package identity or version");
		}
		if (requestedVersion && metadata.version !== requestedVersion) {
			throw new CliUpgradeError(`Official npm registry returned ${metadata.version}, not ${requestedVersion}`);
		}
		if (typeof metadata.dist?.tarball !== "string" || typeof metadata.dist?.integrity !== "string") {
			throw new CliUpgradeError("Official npm metadata is missing tarball integrity information");
		}
		tarballUrlFor(OFFICIAL_REGISTRY, metadata.dist.tarball);
		return { version: metadata.version, tarball: metadata.dist.tarball, integrity: metadata.dist.integrity, url };
	} catch (error) {
		if (error instanceof CliUpgradeError) throw error;
		const wrapped = new CliUpgradeError(`Cannot resolve the version from the official npm registry: ${error.message}`);
		wrapped.retryable = true;
		throw wrapped;
	} finally {
		clearTimeout(timer);
	}
}

async function fetchMetadata(requestedVersion, fetchImpl, timeoutMs, maxAttempts = 3) {
	let lastError;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			return await fetchMetadataOnce(requestedVersion, fetchImpl, timeoutMs);
		} catch (error) {
			lastError = error;
			if (!error?.retryable || attempt >= maxAttempts) throw error;
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 150 * attempt));
		}
	}
	throw lastError;
}

function integrityAlgorithm(integrity) {
	const priority = ["sha512", "sha384", "sha256"];
	const algorithms = new Set(
		integrity
			.split(/\s+/)
			.map((token) => token.split("-")[0])
			.filter((algorithm) => priority.includes(algorithm)),
	);
	const algorithm = priority.find((candidate) => algorithms.has(candidate));
	if (!algorithm) throw new CliUpgradeError("Official npm metadata uses an unsupported integrity algorithm");
	return algorithm;
}

async function defaultRunProcess(options) {
	const { runProcess } = await import("../../dist/server/run-process.js");
	return runProcess(options);
}

function isLegacyBinConflict(result) {
	const output = `${result.stdout}\n${result.stderr}`;
	return /\bEEXIST\b/.test(output) && /(?:^|[\\/ ])(?:pi-web-ui|piwebui|pwu)(?:\.cmd|\.ps1)?(?:\s|$)/m.test(output);
}

function commandError(label, result) {
	const detail = result.spawnError || result.stderr.trim() || result.stdout.trim() || "no output";
	return new CliUpgradeError(`${label} failed: ${detail.split(/\r?\n/).slice(-4).join("\n")}`);
}

async function npmValue(runProcessImpl, npmCli, args, cwd, execPath, env) {
	const result = await runProcessImpl({
		cmd: execPath,
		args: [npmCli, ...args],
		cwd,
		env,
		timeoutMs: 30_000,
		maxBytes: 1024 * 1024,
	});
	if (result.code !== 0 || result.spawnError || result.timedOut) throw commandError(`npm ${args.join(" ")}`, result);
	return result.stdout.trim();
}

async function readInstalledPackage(packageRoot) {
	try {
		const metadata = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
		return metadata?.name === PACKAGE_NAME && VERSION_PATTERN.test(metadata?.version ?? "") ? metadata : null;
	} catch {
		return null;
	}
}

function canonicalPath(target, realpathImpl) {
	const abs = resolve(target);
	try {
		return realpathImpl(abs);
	} catch {
		return abs;
	}
}

export function samePackageRoot(left, right, realpathImpl = realpathSync) {
	const a = canonicalPath(left, realpathImpl);
	const b = canonicalPath(right, realpathImpl);
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function stableEqual(left, right) {
	if (Object.is(left, right)) return true;
	if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
	if (Array.isArray(left) !== Array.isArray(right)) return false;
	if (Array.isArray(left)) {
		if (left.length !== right.length) return false;
		for (let i = 0; i < left.length; i++) {
			if (!stableEqual(left[i], right[i])) return false;
		}
		return true;
	}
	const leftKeys = Object.keys(left).filter((k) => left[k] !== undefined);
	const rightKeys = Object.keys(right).filter((k) => right[k] !== undefined);
	if (leftKeys.length !== rightKeys.length) return false;
	for (const key of leftKeys) {
		if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
		if (!stableEqual(left[key], right[key])) return false;
	}
	return true;
}

function canFastSwapPackages(installedPkg, nextPkg) {
	if (!installedPkg || !nextPkg) return false;
	if (nextPkg.name !== PACKAGE_NAME || !VERSION_PATTERN.test(nextPkg.version ?? "")) return false;
	const fields = [
		"dependencies",
		"optionalDependencies",
		"peerDependencies",
		"peerDependenciesMeta",
		"overrides",
		"bin",
		"os",
		"cpu",
		"engines",
		"bundleDependencies",
		"bundledDependencies",
	];
	for (const field of fields) {
		if (!stableEqual(installedPkg[field], nextPkg[field])) return false;
	}
	if ((installedPkg.scripts?.postinstall ?? null) !== (nextPkg.scripts?.postinstall ?? null)) return false;
	return true;
}

async function tryFastTarballUpgrade({
	tarball,
	packageRoot,
	installed,
	expectedVersion,
	execPath,
	env,
	runProcessImpl,
	log,
}) {
	const nodeModulesDir = join(packageRoot, "node_modules");
	if (!existsSync(nodeModulesDir)) return { ok: false, reason: "no-node-modules" };

	let tarMod;
	try {
		tarMod = await import("tar");
	} catch {
		return { ok: false, reason: "tar-unavailable" };
	}

	const parentDir = dirname(packageRoot);
	const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	const stageDir = join(parentDir, `.keel-upgrade-stage-${suffix}`);
	const backupDir = join(parentDir, `.keel-upgrade-bak-${suffix}`);
	let movedNodeModules = false;
	let backedUpOld = false;
	let swappedNew = false;

	try {
		await mkdir(stageDir, { recursive: true, mode: 0o755 });
	} catch {
		return { ok: false, reason: "parent-not-writable" };
	}

	try {
		await tarMod.x({ file: tarball, cwd: stageDir, strip: 1 });

		const nextPkg = await readInstalledPackage(stageDir);
		if (!nextPkg || nextPkg.version !== expectedVersion || !canFastSwapPackages(installed, nextPkg)) {
			return { ok: false, reason: "manifest-changed" };
		}

		// Atomic transaction: move node_modules -> backup old -> promote stage
		await rename(nodeModulesDir, join(stageDir, "node_modules"));
		movedNodeModules = true;

		await rename(packageRoot, backupDir);
		backedUpOld = true;

		await rename(stageDir, packageRoot);
		swappedNew = true;

		const postinstallPath = join(packageRoot, "bin", "postinstall.mjs");
		if (existsSync(postinstallPath)) {
			const postRes = await runProcessImpl({
				cmd: execPath,
				args: [postinstallPath],
				cwd: packageRoot,
				env,
				timeoutMs: 30_000,
				maxBytes: 1024 * 1024,
			});
			if (postRes.code !== 0 || postRes.spawnError || postRes.timedOut) {
				log(`Warning: postinstall exited with ${postRes.code ?? "error"}`);
			}
		}

		await rm(backupDir, { recursive: true, force: true }).catch(() => {});
		// Ensure bin scripts are executable on POSIX
		if (process.platform !== "win32" && nextPkg.bin) {
			const bins = typeof nextPkg.bin === "string" ? [nextPkg.bin] : Object.values(nextPkg.bin);
			await Promise.all(
				bins
					.filter((rel) => typeof rel === "string" && rel.length > 0)
					.map((rel) => chmod(join(packageRoot, rel), 0o755).catch(() => {})),
			);
		}
		// Sweep any stale upgrade temp directories left by previous crashed runs
		const entries = await readdir(parentDir, { withFileTypes: true }).catch(() => []);
		await Promise.all(
			entries
				.filter(
					(e) =>
						e.isDirectory() && (e.name.startsWith(".keel-upgrade-stage-") || e.name.startsWith(".keel-upgrade-bak-")),
				)
				.map((e) => rm(join(parentDir, e.name), { recursive: true, force: true }).catch(() => {})),
		);
		return { ok: true };
	} catch (error) {
		// Rollback transaction in reverse order
		if (!swappedNew) {
			if (backedUpOld && !existsSync(packageRoot)) {
				await rename(backupDir, packageRoot).catch(() => {});
			}
			if (movedNodeModules && !existsSync(nodeModulesDir) && existsSync(join(stageDir, "node_modules"))) {
				await rename(join(stageDir, "node_modules"), nodeModulesDir).catch(() => {});
			}
		}
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	} finally {
		if (!swappedNew) {
			await rm(stageDir, { recursive: true, force: true }).catch(() => {});
		}
		await rm(backupDir, { recursive: true, force: true }).catch(() => {});
	}
}

async function fetchRaceResponse(sources, metadata, fetchImpl, timeoutMs, log) {
	if (sources.length === 1) {
		const source = sources[0];
		const url = tarballUrlFor(source, metadata.tarball);
		log(`Downloading from ${source} ...`);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const response = await fetchImpl(url, {
				signal: controller.signal,
				headers: { accept: "application/octet-stream", "user-agent": "keel-cli-upgrade/1" },
			});
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			if (!response.body) throw new Error("empty response body");
			return { source, url, response, controller, timer };
		} catch (error) {
			clearTimeout(timer);
			throw Object.assign(error instanceof Error ? error : new Error(String(error)), { failedSource: source });
		}
	}

	const controllers = sources.map(() => new AbortController());
	const timers = [];
	const staggerMs = 80;
	let settled = false;

	const attemptSource = async (source, index) => {
		if (index > 0) {
			await new Promise((resolveDelay) => {
				const t = setTimeout(resolveDelay, staggerMs);
				controllers[index].signal.addEventListener(
					"abort",
					() => {
						clearTimeout(t);
						resolveDelay();
					},
					{ once: true },
				);
			});
		}
		if (settled || controllers[index].signal.aborted) throw new Error("aborted");
		const url = tarballUrlFor(source, metadata.tarball);
		if (index === 0) log(`Downloading from ${source} ...`);
		const timer = setTimeout(() => controllers[index].abort(), timeoutMs);
		timers.push(timer);
		try {
			const response = await fetchImpl(url, {
				signal: controllers[index].signal,
				headers: { accept: "application/octet-stream", "user-agent": "keel-cli-upgrade/1" },
			});
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			if (!response.body) throw new Error("empty response body");
			return { source, url, response, controller: controllers[index], timer, index };
		} catch (error) {
			clearTimeout(timer);
			throw Object.assign(error instanceof Error ? error : new Error(String(error)), { failedSource: source });
		}
	};

	try {
		const winner = await Promise.any(sources.map((source, index) => attemptSource(source, index)));
		settled = true;
		for (let i = 0; i < controllers.length; i++) {
			if (i !== winner.index) controllers[i].abort();
		}
		if (winner.index !== 0) {
			log(`Switched to fastest mirror: ${winner.source}`);
		}
		return winner;
	} catch (aggregate) {
		settled = true;
		for (const t of timers) clearTimeout(t);
		const errors = aggregate instanceof AggregateError ? aggregate.errors : [aggregate];
		for (const err of errors) {
			if (err?.failedSource) log(`  unavailable (${err.failedSource}): ${err.message}`);
		}
		throw new CliUpgradeError("All download sources failed; the existing installation was not replaced");
	}
}

async function downloadWinnerToVerifiedTarball({
	winner,
	integrity,
	directory,
	maxBytes,
	stallTimeoutMs = STALL_TIMEOUT_MS,
}) {
	const { response, controller, timer } = winner;
	const file = join(directory, `${PACKAGE_NAME}.tgz`);
	let size = 0;
	let stallTimer = null;
	const resetStall = () => {
		if (stallTimer !== null) clearTimeout(stallTimer);
		if (stallTimeoutMs > 0 && Number.isFinite(stallTimeoutMs)) {
			stallTimer = setTimeout(() => controller.abort(), stallTimeoutMs);
		}
	};
	resetStall();
	try {
		const declaredSize = Number(response.headers.get("content-length"));
		if (Number.isFinite(declaredSize) && declaredSize > maxBytes) throw new Error("package exceeds the size limit");
		const algorithm = integrityAlgorithm(integrity);
		const expected = integrity
			.split(/\s+/)
			.find((token) => token.startsWith(`${algorithm}-`))
			.slice(algorithm.length + 1);
		const hash = createHash(algorithm);
		const guard = new Transform({
			transform(chunk, _encoding, callback) {
				resetStall();
				size += chunk.length;
				if (size > maxBytes) {
					callback(new Error("package exceeds the size limit"));
					return;
				}
				hash.update(chunk);
				callback(null, chunk);
			},
		});
		await pipeline(Readable.fromWeb(response.body), guard, createWriteStream(file, { flags: "wx", mode: 0o600 }));
		const actual = hash.digest("base64");
		const expectedBuffer = Buffer.from(expected, "base64");
		const actualBuffer = Buffer.from(actual, "base64");
		if (expectedBuffer.length === 0 || !timingSafeEqual(expectedBuffer, actualBuffer)) {
			throw new Error("integrity verification failed");
		}
		return file;
	} catch (error) {
		controller.abort();
		throw error;
	} finally {
		if (stallTimer !== null) clearTimeout(stallTimer);
		clearTimeout(timer);
	}
}

function inferGlobalNpmPaths(selfRoot) {
	const absSelf = resolve(selfRoot);
	const modDir = dirname(absSelf);
	if (absSelf.endsWith(join("node_modules", PACKAGE_NAME))) {
		const parent = dirname(modDir);
		const prefix =
			process.platform !== "win32" && parent.endsWith(`${delimiter === ":" ? "/lib" : "\\lib"}`)
				? dirname(parent)
				: parent;
		if (isAbsolute(prefix) && isAbsolute(modDir)) {
			return { prefix, globalRoot: modDir };
		}
	}
	return null;
}

export async function runCliUpgrade(options = {}) {
	const {
		cwd = process.cwd(),
		currentVersion = null,
		deps = {},
		dryRun = false,
		log = (message) => console.log(message),
		requestedVersion = null,
	} = options;
	const fetchImpl = deps.fetchImpl ?? fetch;
	const runProcessImpl = deps.runProcess ?? defaultRunProcess;
	const execPath = deps.execPath ?? process.execPath;
	const env = { ...(deps.env ?? process.env) };
	const nodeDir = dirname(execPath);
	env.PATH = `${nodeDir}${delimiter}${env.PATH ?? env.Path ?? ""}`;
	const exists = deps.exists ?? existsSync;
	const temporaryRoot = deps.tmpdir ?? tmpdir;
	const timeoutMs = deps.timeoutMs ?? METADATA_TIMEOUT_MS;

	await assertUpgradeDirectory(cwd);
	const npmCli = resolveNpmCli(execPath, exists, env.npm_execpath);
	const selfRoot = deps.selfRoot ?? DEFAULT_SELF_ROOT;
	const inferred = !deps.runProcess ? inferGlobalNpmPaths(selfRoot) : null;
	const envRegistry = !deps.runProcess && env.npm_config_registry ? env.npm_config_registry : null;

	let registryPromise;
	if (envRegistry) {
		try {
			registryPromise = Promise.resolve({ ok: true, value: normalizeRegistry(envRegistry) });
		} catch (error) {
			registryPromise = Promise.resolve({ ok: false, error });
		}
	} else {
		registryPromise = npmValue(runProcessImpl, npmCli, ["config", "get", "registry"], cwd, execPath, env)
			.then((val) => ({ ok: true, value: normalizeRegistry(val) }))
			.catch((error) => ({ ok: false, error }));
	}

	const [registryResult, prefix, globalRoot] = await Promise.all([
		registryPromise,
		inferred
			? Promise.resolve(inferred.prefix)
			: npmValue(runProcessImpl, npmCli, ["prefix", "-g"], cwd, execPath, env),
		inferred
			? Promise.resolve(inferred.globalRoot)
			: npmValue(runProcessImpl, npmCli, ["root", "-g"], cwd, execPath, env),
	]);
	let configuredRegistry = null;
	if (registryResult.ok) {
		configuredRegistry = registryResult.value;
	} else {
		log(`Warning: ${registryResult.error.message}; falling back to the official registry for downloads.`);
	}
	if (!isAbsolute(prefix) || !isAbsolute(globalRoot))
		throw new CliUpgradeError("npm returned a non-absolute global path");
	const packageRoot = join(globalRoot, PACKAGE_NAME);
	if (!samePackageRoot(selfRoot, packageRoot, deps.realpath ?? realpathSync)) {
		throw new CliUpgradeError(
			`Refusing to upgrade: this CLI is running from ${selfRoot}, not the global installation (${packageRoot}). ` +
				`keel upgrade only upgrades a global npm installation; installing globally would create a second copy without updating the running version. ` +
				`Upgrade using your installation method (for a directory install, run \`npm i ${PACKAGE_NAME}@${requestedVersion ?? "latest"}\` in that directory).`,
		);
	}
	const [installed, metadata] = await Promise.all([
		readInstalledPackage(packageRoot),
		fetchMetadata(requestedVersion, fetchImpl, timeoutMs),
	]);
	const effectiveCurrent = installed?.version ?? currentVersion;
	const sources = registryChain(configuredRegistry);
	const command = `npm install --global --prefix ${JSON.stringify(prefix)} ${PACKAGE_NAME}@${metadata.version}`;

	log(`Current version: ${effectiveCurrent ?? "not installed globally"}`);
	log(`Official target:   ${metadata.version} (${metadata.url})`);
	log(`Global prefix:     ${prefix}`);
	log("Download sources:");
	for (const source of sources) log(`  ${source}`);
	log(`Install command:   ${command} <official-integrity-verified.tgz>`);
	if (dryRun) {
		log("Dry run: no package was downloaded or installed.");
		return {
			dryRun: true,
			changed: false,
			currentVersion: effectiveCurrent,
			...metadata,
			sources,
			prefix,
			packageRoot,
		};
	}
	if (installed?.version === metadata.version) {
		log(`Already up to date: ${PACKAGE_NAME}@${metadata.version}.`);
		return {
			dryRun: false,
			changed: false,
			currentVersion: effectiveCurrent,
			...metadata,
			sources,
			prefix,
			packageRoot,
		};
	}
	if (effectiveCurrent && compareVersions(metadata.version, effectiveCurrent) < 0) {
		log(`Warning: the requested version ${metadata.version} is older than ${effectiveCurrent}.`);
	}

	const temporaryDirectories = [];
	const remainingSources = [...sources];
	const canFastPath =
		(deps.allowFastPath === true || (!deps.runProcess && deps.allowFastPath !== false)) && installed !== null;
	try {
		while (remainingSources.length > 0) {
			const directory = await mkdtemp(join(temporaryRoot(), "keel-upgrade-"));
			temporaryDirectories.push(directory);
			const winner = await fetchRaceResponse(
				remainingSources,
				metadata,
				fetchImpl,
				deps.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS,
				log,
			);
			let tarball;
			try {
				tarball = await downloadWinnerToVerifiedTarball({
					winner,
					integrity: metadata.integrity,
					directory,
					maxBytes: deps.maxTarballBytes ?? MAX_TARBALL_BYTES,
				});
			} catch (error) {
				log(`  unavailable (${winner.source}): ${error.message}`);
				const idx = remainingSources.indexOf(winner.source);
				if (idx !== -1) remainingSources.splice(idx, 1);
				continue;
			}
			log("Integrity verified. Installing ...");
			if (canFastPath) {
				const fast = await tryFastTarballUpgrade({
					tarball,
					packageRoot,
					installed,
					expectedVersion: metadata.version,
					execPath,
					env,
					runProcessImpl,
					log,
				});
				if (fast.ok) {
					log(
						`Upgraded ${PACKAGE_NAME} to ${metadata.version} (fast-path). Run keel restart to restart a running instance.`,
					);
					return {
						dryRun: false,
						changed: true,
						fastPath: true,
						currentVersion: effectiveCurrent,
						...metadata,
						sources,
						prefix,
						packageRoot,
						source: winner.source,
					};
				}
				log(`Fast-path skipped (${fast.reason}); running full npm install ...`);
			}
			const result = await runProcessImpl({
				cmd: execPath,
				args: [
					npmCli,
					"install",
					"--global",
					"--prefix",
					prefix,
					"--registry",
					winner.source,
					"--prefer-offline",
					"--no-audit",
					"--no-fund",
					"--package-lock=false",
					"--include=optional",
					"--ignore-scripts=false",
					"--allow-scripts=node-pty",
					tarball,
				],
				cwd,
				env,
				timeoutMs: deps.npmTimeoutMs ?? NPM_TIMEOUT_MS,
				maxBytes: 4 * 1024 * 1024,
				onLine: (line) => log(line),
				onStderrLine: (line) => log(line),
			});
			if (result.code !== 0 || result.spawnError || result.timedOut || result.unstopped) {
				if (isLegacyBinConflict(result)) {
					throw new CliUpgradeError(
						"The legacy pi-web-ui package still owns overlapping command aliases. " +
							"Run npm uninstall -g pi-web-ui, then retry keel upgrade. Your keel data directory is not removed.",
					);
				}
				throw commandError("npm install", result);
			}
			const verified = await readInstalledPackage(packageRoot);
			if (verified?.version !== metadata.version) {
				throw new CliUpgradeError(
					`Installed package verification failed: expected ${PACKAGE_NAME}@${metadata.version}`,
				);
			}
			log(`Upgraded ${PACKAGE_NAME} to ${metadata.version}. Run keel restart to restart a running instance.`);
			return {
				dryRun: false,
				changed: true,
				currentVersion: effectiveCurrent,
				...metadata,
				sources,
				prefix,
				packageRoot,
				source: winner.source,
			};
		}
	} finally {
		await Promise.all(temporaryDirectories.map((directory) => rm(directory, { recursive: true, force: true })));
	}
	throw new CliUpgradeError("All download sources failed; the existing installation was not replaced");
}
