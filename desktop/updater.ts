/**
 * 桌面自动更新：主进程里的唯一状态机。
 *
 * 设计要点（参考 yetone/magpie 的 self-update 模型）：
 * 1. 单一事实源：更新状态只存在主进程，渲染层拿到的是**快照**而不是增量事件。
 *    旧实现在启动时 `checkForUpdates()` 广播 `available`，但网页要等几秒才挂载监听，
 *    事件丢掉后更新面板永远显示「检查更新」——快照 + `getState()` 从结构上避免这件事。
 * 2. 先判断「这份拷贝能不能替换自己」，再谈下载：便携包 / 解压包 / 开发模式没有
 *    `app-update.yml`，或者本身就不该被覆盖，一律走 manual 模式并把原因告诉用户，
 *    而不是等 electron-updater 抛一句英文错误。
 * 3. 失败要分类：网络 / feed 未就绪 / 无写权限 / 磁盘满 / 系统拒绝签名，前端据此给
 *    不同的下一步（重试 vs. 去下载页换包），原始信息只作为细节展示。
 * 4. 发布说明是更新体验的一部分：`fullChangelog` 让 electron-updater 把「从当前版本
 *    到目标版本」之间每个 release 的说明都给出来，落后多少个版本也由此可知。
 *
 * 本模块不 import electron / electron-updater 的运行时值（只 import type），
 * 因此可以在 vitest 里直接跑：主进程只负责把真实 autoUpdater 适配进来。
 */
import type { RuntimePlan, RuntimeUpdater, RuntimeUpdaterErrorCode, RuntimeUpdaterEvent } from "./runtime-updater.js";

export type UpdaterMode = "auto" | "manual";

export type UpdaterModeReason = "ready" | "dev" | "portable" | "no-feed" | "forced";

export type UpdaterPhase = "idle" | "checking" | "available" | "downloading" | "downloaded" | "up-to-date" | "error";

export type UpdaterErrorCode = "network" | "feed" | "permission" | "disk" | "signature" | "unknown";

export interface UpdaterReleaseNote {
	version: string;

	markdown: string;
}

export interface UpdaterState {
	mode: UpdaterMode;
	modeReason: UpdaterModeReason;
	phase: UpdaterPhase;

	currentVersion: string;

	targetVersion: string | null;

	releasesBehind: number;

	notes: UpdaterReleaseNote[];

	notesCut: boolean;
	percent: number;
	transferred: number;
	total: number;
	bytesPerSecond: number;

	skippedVersion: string | null;
	errorCode: UpdaterErrorCode | null;
	error: string | null;

	checkedAt: number | null;

	releasesUrl: string;

	runtime: RuntimeUpdaterState;
}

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

export interface RuntimeUpdaterState {
	enabled: boolean;
	phase: RuntimeUpdaterPhase;

	currentVersion: string | null;
	targetVersion: string | null;
	percent: number;
	transferred: number;
	total: number;
	errorCode: RuntimeUpdaterErrorCode | null;
	error: string | null;
	checkedAt: number | null;
}

export function initialRuntimeUpdaterState(input: {
	enabled: boolean;
	currentVersion?: string | null;
}): RuntimeUpdaterState {
	return {
		enabled: input.enabled,
		phase: input.enabled ? "idle" : "disabled",
		currentVersion: normalizeVersion(input.currentVersion ?? null),
		targetVersion: null,
		percent: 0,
		transferred: 0,
		total: 0,
		errorCode: null,
		error: null,
		checkedAt: null,
	};
}

export function reduceRuntimeUpdater(
	state: RuntimeUpdaterState,
	event: RuntimeUpdaterEvent,
	now: number = Date.now(),
): RuntimeUpdaterState {
	switch (event.type) {
		case "checking":
			return { ...state, phase: "checking", error: null, errorCode: null, percent: 0, transferred: 0, total: 0 };
		case "available":
			return {
				...state,
				phase: "available",
				targetVersion: normalizeVersion(event.version),
				error: null,
				errorCode: null,
				checkedAt: now,
			};
		case "up-to-date":
			return { ...state, phase: "up-to-date", targetVersion: null, error: null, errorCode: null, checkedAt: now };
		case "progress":
			return {
				...state,
				phase: "downloading",
				percent: clampPercent(event.percent),
				transferred: nonNegative(event.transferred),
				total: nonNegative(event.total),
			};
		case "staged":
			return {
				...state,
				phase: "staged",
				targetVersion: normalizeVersion(event.version),
				percent: 100,
				error: null,
				errorCode: null,
			};
		case "applying":
			return {
				...state,
				phase: "applying",
				targetVersion: normalizeVersion(event.version),
				error: null,
				errorCode: null,
			};
		case "done":
			return {
				...state,
				phase: "done",
				currentVersion: normalizeVersion(event.version),
				targetVersion: null,
				percent: 100,
				error: null,
				errorCode: null,
			};
		case "cancelled":
			return {
				...state,
				phase: state.targetVersion ? "available" : "idle",
				percent: 0,
				transferred: 0,
				total: 0,
				error: null,
				errorCode: null,
			};
		case "error":
			return { ...state, phase: "error", errorCode: event.code, error: event.message, percent: 0 };
		default:
			return state;
	}
}

export type UpdaterEvent =
	| { type: "checking" }
	| { type: "available"; version: string; notes?: unknown }
	| { type: "up-to-date"; version?: string | null }
	| { type: "progress"; percent?: number; transferred?: number; total?: number; bytesPerSecond?: number }
	| { type: "downloaded"; version?: string | null }
	| { type: "error"; message?: string; code?: UpdaterErrorCode }
	| { type: "cancelled" }
	| { type: "skipped"; version: string | null }
	| { type: "runtime"; event: RuntimeUpdaterEvent };

export const MAX_NOTE_RELEASES = 20;

export const MAX_NOTE_CHARS = 3000;

export const MAX_NOTES_CHARS = 40000;

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function clampPercent(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : 0;
}

function nonNegative(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function normalizeVersion(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const v = value.trim().replace(/^v/i, "");
	return v ? v : null;
}

export function normalizeReleaseNotes(
	raw: unknown,
	fallbackVersion: string | null = null,
): { notes: UpdaterReleaseNote[]; cut: boolean } {
	const notes: UpdaterReleaseNote[] = [];
	let cut = false;
	let budget = MAX_NOTES_CHARS;
	const push = (version: string, markdown: unknown) => {
		if (typeof markdown !== "string") return;
		const text = markdown.trim();
		if (!text) return;
		if (notes.length >= MAX_NOTE_RELEASES || budget <= 0) {
			cut = true;
			return;
		}
		const clipped = text.length > MAX_NOTE_CHARS ? text.slice(0, MAX_NOTE_CHARS) : text;

		const limited = clipped.length > budget ? clipped.slice(0, budget) : clipped;
		if (limited.length !== text.length) cut = true;
		budget -= limited.length;
		notes.push({ version, markdown: limited });
	};
	if (Array.isArray(raw)) {
		for (const entry of raw) {
			const record = asRecord(entry);
			if (!record) continue;
			const version = normalizeVersion(record.version) ?? fallbackVersion ?? "";
			push(version, record.note ?? record.notes);
		}
	} else if (typeof raw === "string") {
		push(fallbackVersion ?? "", raw);
	}
	return { notes, cut };
}

export function classifyUpdaterError(error: unknown): UpdaterErrorCode {
	const message = typeof error === "string" ? error : error instanceof Error ? error.message : String(error ?? "");
	const text = message.toLowerCase();
	if (!text) return "unknown";
	if (/enospc|no space left|disk is full|磁盘空间/.test(text)) return "disk";
	if (/eacces|eperm|operation not permitted|permission denied|权限/.test(text)) return "permission";
	if (/code ?signature|not signed|signature (?:invalid|verification)|amfi|gatekeeper|squirrel/.test(text))
		return "signature";
	if (
		/enotfound|econnrefused|etimedout|eai_again|enetunreach|econnreset|socket hang up|getaddrinfo|internet disconnected|err_internet_disconnected|err_name_not_resolved|err_connection|err_network|network|timed? ?out/.test(
			text,
		)
	)
		return "network";
	if (
		/releases feed|latest\.ya?ml|latest-(?:mac|linux)\.yml|no published versions|channel file|404|403|invalid release|err_updater_/.test(
			text,
		)
	)
		return "feed";
	return "unknown";
}

export function releasesUrlFor(version: string | null | undefined, repo = "xing-shuyin/keel"): string {
	const v = normalizeVersion(version);
	return v ? `https://github.com/${repo}/releases/tag/v${v}` : `https://github.com/${repo}/releases/latest`;
}

export function initialUpdaterState(input: {
	currentVersion: string;
	mode: UpdaterMode;
	modeReason: UpdaterModeReason;
	skippedVersion?: string | null;
	runtime?: RuntimeUpdaterState;
}): UpdaterState {
	return {
		mode: input.mode,
		modeReason: input.modeReason,
		phase: "idle",
		currentVersion: normalizeVersion(input.currentVersion) ?? input.currentVersion,
		targetVersion: null,
		releasesBehind: 0,
		notes: [],
		notesCut: false,
		percent: 0,
		transferred: 0,
		total: 0,
		bytesPerSecond: 0,
		skippedVersion: normalizeVersion(input.skippedVersion ?? null),
		errorCode: null,
		error: null,
		checkedAt: null,
		releasesUrl: releasesUrlFor(null),
		runtime: input.runtime ?? initialRuntimeUpdaterState({ enabled: false }),
	};
}

export function reduceUpdater(state: UpdaterState, event: UpdaterEvent, now: number = Date.now()): UpdaterState {
	switch (event.type) {
		case "runtime":
			return { ...state, runtime: reduceRuntimeUpdater(state.runtime, event.event, now) };
		case "checking":
			return { ...state, phase: "checking", error: null, errorCode: null };
		case "available": {
			const version = normalizeVersion(event.version) ?? state.targetVersion;
			const { notes, cut } = normalizeReleaseNotes(event.notes, version);
			return {
				...state,
				phase: "available",
				targetVersion: version,
				releasesBehind: notes.length,
				notes,
				notesCut: cut,
				percent: 0,
				transferred: 0,
				total: 0,
				bytesPerSecond: 0,
				error: null,
				errorCode: null,
				checkedAt: now,
				releasesUrl: releasesUrlFor(version),
			};
		}
		case "up-to-date":
			return {
				...state,
				phase: "up-to-date",
				currentVersion: normalizeVersion(event.version) ?? state.currentVersion,
				targetVersion: null,
				releasesBehind: 0,
				notes: [],
				notesCut: false,
				error: null,
				errorCode: null,
				checkedAt: now,
			};
		case "progress": {
			const total = nonNegative(event.total) || state.total;
			const transferred = nonNegative(event.transferred) || state.transferred;

			const percent =
				typeof event.percent === "number" && Number.isFinite(event.percent)
					? clampPercent(event.percent)
					: total > 0
						? clampPercent((transferred / total) * 100)
						: state.percent;
			return {
				...state,
				phase: "downloading",
				percent,
				transferred,
				total,
				bytesPerSecond: nonNegative(event.bytesPerSecond),
			};
		}
		case "downloaded": {
			const version = normalizeVersion(event.version) ?? state.targetVersion;
			return {
				...state,
				phase: "downloaded",
				targetVersion: version,
				percent: 100,
				total: state.total || state.transferred,
				transferred: state.total || state.transferred,
				bytesPerSecond: 0,
				error: null,
				errorCode: null,
				checkedAt: now,
				releasesUrl: releasesUrlFor(version),
			};
		}
		case "error":
			return {
				...state,
				phase: "error",
				error: (event.message ?? "unknown error").slice(0, 2000),
				errorCode: event.code ?? classifyUpdaterError(event.message),
				percent: 0,
				transferred: 0,
				total: 0,
				bytesPerSecond: 0,
			};
		case "cancelled":
			return {
				...state,
				phase: state.targetVersion ? "available" : "idle",
				percent: 0,
				transferred: 0,
				total: 0,
				bytesPerSecond: 0,
				error: null,
				errorCode: null,
			};
		case "skipped":
			return { ...state, skippedVersion: normalizeVersion(event.version) };
		default:
			return state;
	}
}

export interface UpdaterModeInput {
	isPackaged: boolean;

	portable: boolean;

	hasUpdateFeed: boolean;

	override?: string | null;
}

export function resolveUpdaterMode(input: UpdaterModeInput): { mode: UpdaterMode; reason: UpdaterModeReason } {
	const override = (input.override ?? "").trim().toLowerCase();
	if (override === "manual") return { mode: "manual", reason: "forced" };
	if (override === "auto") return { mode: "auto", reason: "ready" };
	if (!input.isPackaged) return { mode: "manual", reason: "dev" };
	if (input.portable) return { mode: "manual", reason: "portable" };
	if (!input.hasUpdateFeed) return { mode: "manual", reason: "no-feed" };
	return { mode: "auto", reason: "ready" };
}

export interface UpdaterPrefs {
	skipVersion: string | null;
}

export const DEFAULT_UPDATER_PREFS: UpdaterPrefs = { skipVersion: null };

export interface UpdaterAdapter {
	autoDownload: boolean;
	autoInstallOnAppQuit: boolean;
	fullChangelog?: boolean;
	on(event: string, listener: (payload: unknown) => void): unknown;
	checkForUpdates(): Promise<unknown>;
	downloadUpdate(cancellationToken?: unknown): Promise<unknown>;
	quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface UpdaterCancelToken {
	cancel(): void;
}

export interface AutoUpdaterLike {
	autoDownload: boolean;
	autoInstallOnAppQuit: boolean;
	fullChangelog: boolean;
	on(event: string, listener: (payload: never) => void): unknown;
	checkForUpdates(): Promise<unknown>;
	downloadUpdate(cancellationToken?: unknown): Promise<unknown>;
	quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export function autoUpdaterAdapter(autoUpdater: AutoUpdaterLike): UpdaterAdapter {
	return {
		get autoDownload() {
			return autoUpdater.autoDownload;
		},
		set autoDownload(value: boolean) {
			autoUpdater.autoDownload = value;
		},
		get autoInstallOnAppQuit() {
			return autoUpdater.autoInstallOnAppQuit;
		},
		set autoInstallOnAppQuit(value: boolean) {
			autoUpdater.autoInstallOnAppQuit = value;
		},
		get fullChangelog() {
			return autoUpdater.fullChangelog;
		},
		set fullChangelog(value: boolean) {
			autoUpdater.fullChangelog = value;
		},

		on: (name, listener) => autoUpdater.on(name as never, listener as never),
		checkForUpdates: () => autoUpdater.checkForUpdates(),
		downloadUpdate: (token) => autoUpdater.downloadUpdate(token),
		quitAndInstall: (isSilent, isForceRunAfter) => autoUpdater.quitAndInstall(isSilent, isForceRunAfter),
	};
}

export interface UpdaterControllerOptions {
	adapter?: UpdaterAdapter | null;
	mode: { mode: UpdaterMode; reason: UpdaterModeReason };
	currentVersion: string;
	loadPrefs?: () => UpdaterPrefs;
	savePrefs?: (prefs: UpdaterPrefs) => void;

	publish: (state: UpdaterState) => void;
	createCancelToken?: () => UpdaterCancelToken | null;
	now?: () => number;
	log?: (message: string) => void;

	autoDownload?: boolean;

	initialCheckDelayMs?: number;

	checkIntervalMs?: number;
	maxCheckIntervalMs?: number;
	timers?: {
		setTimeout: (fn: () => void, ms: number) => unknown;
		clearTimeout: (handle: unknown) => void;
	};

	runtimeEnabled?: boolean;

	runtimeCurrentVersion?: () => string | null;
}

export interface RuntimeChannel {
	engine: RuntimeUpdater;
	applySwitch: (plan: RuntimePlan) => Promise<void>;
	currentVersion?: () => string | null;
}

export type UpdaterChannelName = "shell" | "runtime";

export interface UpdaterController {
	getState(): UpdaterState;

	check(options?: { manual?: boolean; channel?: UpdaterChannelName }): Promise<boolean>;
	download(options?: { channel?: UpdaterChannelName }): Promise<boolean>;
	cancelDownload(options?: { channel?: UpdaterChannelName }): boolean;
	skip(version: string | null): void;
	quitAndInstall(): boolean;

	applyRuntime(): Promise<boolean>;
	attach(adapter: UpdaterAdapter | null): void;
	attachRuntime(channel: RuntimeChannel | null): void;

	pushRuntimeEvent(event: RuntimeUpdaterEvent): void;
	start(): void;
	dispose(): void;
}

function eventFor(name: string, payload: unknown): UpdaterEvent | null {
	const info = asRecord(payload);
	switch (name) {
		case "checking-for-update":
			return { type: "checking" };
		case "update-available":
			return {
				type: "available",
				version: normalizeVersion(info?.version) ?? "",
				notes: info?.releaseNotes ?? null,
			};
		case "update-not-available":
			return { type: "up-to-date", version: normalizeVersion(info?.version) };
		case "download-progress":
			return {
				type: "progress",
				percent: typeof info?.percent === "number" ? (info.percent as number) : undefined,
				transferred: info?.transferred as number | undefined,
				total: info?.total as number | undefined,
				bytesPerSecond: info?.bytesPerSecond as number | undefined,
			};
		case "update-downloaded":
			return { type: "downloaded", version: normalizeVersion(info?.version) };
		case "update-cancelled":
			return { type: "cancelled" };
		case "error": {
			const error = payload instanceof Error ? payload : asRecord(payload);
			const message =
				error instanceof Error ? error.message : typeof error?.message === "string" ? error.message : String(payload);
			return { type: "error", message };
		}
		default:
			return null;
	}
}

export function createUpdaterController(options: UpdaterControllerOptions): UpdaterController {
	const now = options.now ?? (() => Date.now());
	const log = options.log ?? (() => {});
	const timers = options.timers ?? {
		setTimeout: (fn, ms) => setTimeout(fn, ms),
		clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
	};
	const initialDelay = options.initialCheckDelayMs ?? 15_000;
	const interval = options.checkIntervalMs ?? 6 * 60 * 60 * 1000;
	const retryBaseMs = Math.min(5 * 60 * 1000, interval);
	const maxInterval = options.maxCheckIntervalMs ?? 24 * 60 * 60 * 1000;

	const prefs: UpdaterPrefs = { ...DEFAULT_UPDATER_PREFS, ...options.loadPrefs?.() };
	let adapter: UpdaterAdapter | null = options.adapter ?? null;
	let state = initialUpdaterState({
		currentVersion: options.currentVersion,
		mode: options.mode.mode,
		modeReason: options.mode.reason,
		skippedVersion: prefs.skipVersion,
		runtime: initialRuntimeUpdaterState({
			enabled: options.runtimeEnabled === true,
			currentVersion: options.runtimeCurrentVersion?.() ?? null,
		}),
	});
	let runtime: RuntimeChannel | null = null;
	let runtimeBusy = false;
	let cancelToken: UpdaterCancelToken | null = null;
	let timersRunning = false;
	let pendingTimer: unknown = null;
	let checkInFlight: Promise<boolean> | null = null;
	let downloadInFlight = false;
	let cancelRequested = false;
	let failures = 0;
	let disposed = false;

	const publish = () => {
		try {
			options.publish(state);
		} catch (error) {
			log(`[updater] 广播更新状态失败：${(error as Error).message}`);
		}
	};

	const apply = (event: UpdaterEvent) => {
		const next = reduceUpdater(state, event, now());
		if (next === state) return;
		state = next;
		publish();
	};

	const handleAdapterEvent = (name: string, payload: unknown) => {
		const event = eventFor(name, payload);
		if (!event) return;
		apply(event);
	};

	const persistPrefs = () => {
		try {
			options.savePrefs?.({ ...prefs });
		} catch (error) {
			log(`[updater] 保存更新偏好失败：${(error as Error).message}`);
		}
	};

	const scheduleNext = (delay: number) => {
		if (disposed || !timersRunning) return;
		if (pendingTimer !== null) timers.clearTimeout(pendingTimer);
		pendingTimer = timers.setTimeout(
			() => {
				pendingTimer = null;
				void controller.check({ manual: false }).finally(() => {
					if (disposed || !timersRunning) return;
					const wait = failures === 0 ? interval : Math.min(retryBaseMs * 2 ** (failures - 1), maxInterval);
					scheduleNext(wait);
				});
			},
			Math.max(1000, delay),
		);

		const handle = pendingTimer as { unref?: () => void };
		handle?.unref?.();
	};

	const controller: UpdaterController = {
		getState: () => state,
		attach(next) {
			adapter = next;
			if (!adapter) return;

			adapter.autoDownload = options.autoDownload === true;
			adapter.autoInstallOnAppQuit = state.mode === "auto";

			adapter.fullChangelog = true;
			for (const name of [
				"checking-for-update",
				"update-available",
				"update-not-available",
				"download-progress",
				"update-downloaded",
				"update-cancelled",
				"error",
			]) {
				adapter.on(name, (payload: unknown) => handleAdapterEvent(name, payload));
			}
		},
		async check({ manual = false, channel = "shell" } = {}) {
			if (channel === "runtime") {
				if (!runtime) return false;
				if (runtimeBusy) return false;
				runtimeBusy = true;
				try {
					return await runtime.engine.check();
				} finally {
					runtimeBusy = false;
				}
			}
			if (state.mode === "manual") return false;
			if (!adapter) {
				apply({ type: "error", message: "electron-updater 未加载", code: "unknown" });
				return false;
			}
			if (downloadInFlight || state.phase === "downloading" || state.phase === "downloaded") return false;
			if (checkInFlight) return checkInFlight;

			if (manual) failures = 0;
			apply({ type: "checking" });
			const task = (async () => {
				try {
					await adapter.checkForUpdates();
					failures = 0;
					return true;
				} catch (error) {
					failures += 1;

					if (state.phase === "checking" || state.phase === "idle") {
						apply({
							type: "error",
							message: error instanceof Error ? error.message : String(error),
							code: classifyUpdaterError(error),
						});
					} else {
						log(`[updater] 检查失败：${(error as Error).message}`);
					}
					return false;
				} finally {
					checkInFlight = null;
					if (manual && state.phase === "checking") apply({ type: "up-to-date" });
				}
			})();
			checkInFlight = task;
			return task;
		},
		async download({ channel = "shell" } = {}) {
			if (channel === "runtime") {
				if (!runtime) return false;
				if (runtimeBusy) return false;
				runtimeBusy = true;
				try {
					return await runtime.engine.download();
				} finally {
					runtimeBusy = false;
				}
			}
			if (state.mode === "manual" || !adapter) return false;
			if (downloadInFlight || state.phase === "downloading") return false;
			if (!state.targetVersion) return false;
			downloadInFlight = true;
			cancelRequested = false;
			cancelToken = options.createCancelToken?.() ?? null;
			apply({ type: "progress", percent: 0 });
			try {
				await adapter.downloadUpdate(cancelToken ?? undefined);
				if (state.phase !== "downloaded") apply({ type: "downloaded", version: state.targetVersion });
				return true;
			} catch (error) {
				if (!cancelRequested && state.phase !== "downloaded") {
					apply({ type: "error", message: error instanceof Error ? error.message : String(error) });
				}
				return false;
			} finally {
				downloadInFlight = false;
				cancelRequested = false;
				cancelToken = null;
			}
		},
		cancelDownload({ channel = "shell" } = {}) {
			if (channel === "runtime") return runtime?.engine.cancel() ?? false;
			if (!cancelToken) return false;
			const token = cancelToken;
			cancelToken = null;
			cancelRequested = true;
			apply({ type: "cancelled" });
			token.cancel();
			return true;
		},
		async applyRuntime() {
			if (!runtime) return false;
			if (runtimeBusy) return false;
			runtimeBusy = true;
			try {
				const ok = await runtime.engine.apply(runtime.applySwitch);

				if (ok) {
					const current = runtime.currentVersion?.() ?? state.runtime.currentVersion;
					state = { ...state, runtime: { ...state.runtime, currentVersion: normalizeVersion(current) } };
					publish();
				}
				return ok;
			} finally {
				runtimeBusy = false;
			}
		},
		attachRuntime(channel) {
			runtime = channel;
			const current = channel?.currentVersion?.() ?? options.runtimeCurrentVersion?.() ?? null;
			state = {
				...state,
				runtime: {
					...state.runtime,
					enabled: Boolean(channel),
					phase: channel ? (state.runtime.phase === "disabled" ? "idle" : state.runtime.phase) : "disabled",
					currentVersion: normalizeVersion(current),
				},
			};
			publish();
		},
		pushRuntimeEvent(event) {
			apply({ type: "runtime", event });
		},
		skip(version) {
			prefs.skipVersion = normalizeVersion(version);
			persistPrefs();
			apply({ type: "skipped", version: prefs.skipVersion });
		},
		quitAndInstall() {
			if (!adapter || state.phase !== "downloaded") return false;
			adapter.quitAndInstall(false, true);
			return true;
		},
		start() {
			if (disposed || timersRunning) return;
			timersRunning = true;
			scheduleNext(initialDelay);
		},
		dispose() {
			disposed = true;
			timersRunning = false;
			if (pendingTimer !== null) timers.clearTimeout(pendingTimer);
			pendingTimer = null;
		},
	};

	if (adapter) controller.attach(adapter);
	return controller;
}
