/**
 * 高性能高可靠 HTTP 分片并发下载器（供桌面端 runtime-updater 与 mac-updater 共用）。
 *
 * 设计要点：
 * 1. 零额外 RTT 探测：首请求带 `Range: bytes=0-<probeBytes-1>`；
 *    - 若服务端返回 `206 Partial Content` 且文件 >= 1MB，立即切分为 2MB 动态分片队列由 6 并发 worker 窃取下载，消除慢节点长尾拖尾；
 *    - 若服务端返回 `200 OK`（不支持 Range 或单测 mock），顺势单流接收完，支持断流自动重试/Range 续传。
 * 2. 停滞看门狗（Stall Watchdog）：默认 15s 无新数据字节即主动 abort 当前连接并触发重试，彻底杜绝半开 TCP 挂死。
 * 3. 分片级断点续传重试：单个分片断流/超时/5xx 时，仅从已写入偏移断点续传重试（最多 3 次指数退避），不重下整包。
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface DownloadProgress {
	transferred: number;
	total: number;
	percent: number;
	bytesPerSecond: number;
}

export interface ResilientDownloadOptions {
	url: string;
	destPath: string;
	expectedSize?: number;
	hashAlgorithm?: "sha256" | "sha512";
	hashEncoding?: "hex" | "base64";
	concurrency?: number;
	minChunkedSize?: number;
	chunkSizeBytes?: number;
	maxRetriesPerChunk?: number;
	stallTimeoutMs?: number;
	signal?: AbortSignal;
	fetchImpl?: typeof fetch;
	onProgress?: (progress: DownloadProgress) => void;
}

export interface ResilientDownloadResult {
	size: number;
	digest: string | null;
}

const DEFAULT_CONCURRENCY = 6;
const DEFAULT_MIN_CHUNKED_SIZE = 1024 * 1024;
const DEFAULT_CHUNK_SIZE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_STALL_TIMEOUT_MS = 15_000;
const PROGRESS_INTERVAL_MS = 150;

function parseContentRangeTotal(header: string | null): number | null {
	if (!header) return null;
	const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(header.trim());
	if (!match?.[1]) return null;
	const total = Number.parseInt(match[1], 10);
	return Number.isFinite(total) && total > 0 ? total : null;
}

function parseContentRangeStart(header: string | null): number | null {
	if (!header) return null;
	const match = /^bytes\s+(\d+)-\d+\/(?:\d+|\*)$/i.exec(header.trim());
	if (!match?.[1]) return null;
	const start = Number.parseInt(match[1], 10);
	return Number.isFinite(start) && start >= 0 ? start : null;
}

async function computeFileHash(
	filePath: string,
	algorithm: "sha256" | "sha512",
	encoding: "hex" | "base64",
): Promise<string> {
	return await new Promise((resolve, reject) => {
		const hash = createHash(algorithm);
		createReadStream(filePath)
			.on("error", reject)
			.on("data", (chunk) => hash.update(chunk))
			.on("end", () => resolve(hash.digest(encoding)));
	});
}

/**
 * 用户主动取消只认外部 signal。
 *
 * 不能用 `error.name === "AbortError"` 判断：看门狗 abort 时 pipeline 抛的也是 AbortError
 * （message 常常是 "The operation was aborted"，不带 stall 字样），照旧判定会把「卡死重试」
 * 当成「用户取消」直接放弃——看门狗形同虚设，且结果取决于流错误与 AbortError 谁先冒出来。
 */
function isUserAbort(userSignal: AbortSignal | undefined): boolean {
	return userSignal?.aborted === true;
}

function isNonRetryableHttpError(error: unknown): boolean {
	const msg = error instanceof Error ? error.message : String(error ?? "");
	return /HTTP 4(0[0-9]|1[0-9]|2[0-8])/.test(msg);
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new DOMException("Aborted", "AbortError"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function createAttemptSignal(
	userSignal: AbortSignal | undefined,
	stallTimeoutMs: number,
): { signal: AbortSignal; bump: () => void; didStall: () => boolean; dispose: () => void } {
	const controller = new AbortController();
	let stalled = false;
	let timer: ReturnType<typeof setTimeout> | null = null;

	const resetTimer = () => {
		if (timer !== null) clearTimeout(timer);
		if (stallTimeoutMs > 0 && Number.isFinite(stallTimeoutMs)) {
			timer = setTimeout(() => {
				stalled = true;
				controller.abort(new Error(`Download stalled after ${stallTimeoutMs}ms`));
			}, stallTimeoutMs);
		}
	};

	const onUserAbort = () => {
		if (timer !== null) clearTimeout(timer);
		controller.abort(userSignal?.reason ?? new DOMException("Aborted", "AbortError"));
	};

	if (userSignal?.aborted) {
		onUserAbort();
	} else {
		userSignal?.addEventListener("abort", onUserAbort, { once: true });
		resetTimer();
	}

	return {
		signal: controller.signal,
		bump: resetTimer,
		didStall: () => stalled,
		dispose: () => {
			if (timer !== null) clearTimeout(timer);
			userSignal?.removeEventListener("abort", onUserAbort);
		},
	};
}

export async function downloadFileResilient(options: ResilientDownloadOptions): Promise<ResilientDownloadResult> {
	const {
		url,
		destPath,
		expectedSize = 0,
		hashAlgorithm,
		hashEncoding = "hex",
		concurrency = DEFAULT_CONCURRENCY,
		minChunkedSize = DEFAULT_MIN_CHUNKED_SIZE,
		chunkSizeBytes = DEFAULT_CHUNK_SIZE_BYTES,
		maxRetriesPerChunk = DEFAULT_MAX_RETRIES,
		stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
		signal,
		fetchImpl = fetch,
		onProgress,
	} = options;

	mkdirSync(dirname(destPath), { recursive: true });

	let transferred = 0;
	let totalBytes = expectedSize;
	let lastEmit = 0;
	let lastBytes = 0;

	const emitProgress = (force = false) => {
		if (!onProgress) return;
		const now = Date.now();
		if (!force && now - lastEmit < PROGRESS_INTERVAL_MS) return;
		const dt = Math.max(0.05, (now - (lastEmit || now)) / 1000);
		const bps = lastEmit === 0 ? 0 : Math.max(0, Math.round((transferred - lastBytes) / dt));
		const percent = totalBytes > 0 ? Math.min(100, Math.round((transferred / totalBytes) * 100)) : 0;
		onProgress({ transferred, total: totalBytes, percent, bytesPerSecond: bps });
		lastEmit = now;
		lastBytes = transferred;
	};

	const probeSize = Math.max(256 * 1024, chunkSizeBytes);
	const probeEnd = probeSize - 1;
	const firstAttempt = createAttemptSignal(signal, stallTimeoutMs);
	let firstRes: Response;
	try {
		firstRes = await fetchImpl(url, {
			redirect: "follow",
			signal: firstAttempt.signal,
			headers: concurrency > 1 ? { range: `bytes=0-${probeEnd}` } : undefined,
		});
		if (!firstRes.ok || !firstRes.body) {
			throw new Error(`HTTP ${firstRes.status}`);
		}
		firstAttempt.bump();
	} catch (err) {
		firstAttempt.dispose();
		if (firstAttempt.didStall() && !signal?.aborted) {
			// Fall through to retryable path via fresh single-stream / range attempt
			return await downloadWithFallbackRetries({
				url,
				destPath,
				expectedSize,
				hashAlgorithm,
				hashEncoding,
				concurrency,
				minChunkedSize,
				chunkSizeBytes,
				maxRetriesPerChunk,
				stallTimeoutMs,
				signal,
				fetchImpl,
				onProgress,
			});
		}
		throw err;
	}

	const rangeTotal = firstRes.status === 206 ? parseContentRangeTotal(firstRes.headers.get("content-range")) : null;
	if (rangeTotal && rangeTotal >= minChunkedSize && concurrency > 1) {
		totalBytes = rangeTotal;
		const firstChunkSize = Math.min(probeSize, totalBytes);
		const ranges: Array<{ start: number; end: number }> = [{ start: 0, end: firstChunkSize - 1 }];
		for (let offset = firstChunkSize; offset < totalBytes; offset += chunkSizeBytes) {
			ranges.push({ start: offset, end: Math.min(totalBytes - 1, offset + chunkSizeBytes - 1) });
		}

		const fh = await open(destPath, "w", 0o600);
		try {
			await fh.truncate(totalBytes);

			const writeChunkStream = async (
				body: ReadableStream<Uint8Array>,
				startOffset: number,
				expectedEnd: number,
				bumpWatchdog: () => void,
			): Promise<number> => {
				let cursor = startOffset;
				const reader = Readable.fromWeb(body as unknown as import("node:stream/web").ReadableStream<Uint8Array>);
				for await (const rawChunk of reader) {
					if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
					bumpWatchdog();
					const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
					const maxWritable = expectedEnd - cursor + 1;
					if (maxWritable <= 0) break;
					const slice = buf.length > maxWritable ? buf.subarray(0, maxWritable) : buf;
					await fh.write(slice, 0, slice.length, cursor);
					cursor += slice.length;
					transferred += slice.length;
					emitProgress();
					if (cursor > expectedEnd) break;
				}
				return cursor;
			};

			const downloadRangeWithRetry = async (
				range: { start: number; end: number },
				initialRes?: Response,
				initialAttempt?: ReturnType<typeof createAttemptSignal>,
			): Promise<void> => {
				let cursor = range.start;
				let resToConsume = initialRes;
				let attemptGuard = initialAttempt;
				for (let attempt = 0; attempt <= maxRetriesPerChunk; attempt++) {
					try {
						if (!resToConsume) {
							attemptGuard = createAttemptSignal(signal, stallTimeoutMs);
							const res = await fetchImpl(url, {
								redirect: "follow",
								signal: attemptGuard.signal,
								headers: { range: `bytes=${cursor}-${range.end}` },
							});
							if (res.status !== 206 && res.status !== 200) {
								throw new Error(`HTTP ${res.status}`);
							}
							if (!res.body) throw new Error("empty response body");
							const actualStart =
								res.status === 206 ? (parseContentRangeStart(res.headers.get("content-range")) ?? cursor) : 0;
							if (res.status === 200 && cursor > 0) {
								throw new Error("server ignored range resume");
							}
							if (actualStart !== cursor) {
								throw new Error(`unexpected range start ${actualStart} != ${cursor}`);
							}
							attemptGuard.bump();
							resToConsume = res;
						}
						cursor = await writeChunkStream(resToConsume.body!, cursor, range.end, () => attemptGuard?.bump());
						attemptGuard?.dispose();
						attemptGuard = undefined;
						resToConsume = undefined;
						if (cursor > range.end) return;
						throw new Error(`incomplete chunk (${cursor - range.start}/${range.end - range.start + 1})`);
					} catch (error) {
						const stalled = attemptGuard?.didStall() ?? false;
						attemptGuard?.dispose();
						attemptGuard = undefined;
						resToConsume = undefined;
						if (isUserAbort(signal) || (!stalled && isNonRetryableHttpError(error)) || attempt >= maxRetriesPerChunk) {
							throw stalled && !isUserAbort(signal)
								? new Error(`chunk download stalled after ${stallTimeoutMs}ms`)
								: error;
						}
						await sleepWithAbort(200 * (attempt + 1), signal);
					}
				}
			};

			const tasks: Array<Promise<void>> = [downloadRangeWithRetry(ranges[0]!, firstRes, firstAttempt)];
			let nextIdx = 1;
			const tailConcurrency = Math.min(concurrency - 1, ranges.length - 1);
			for (let w = 0; w < tailConcurrency; w++) {
				tasks.push(
					(async () => {
						while (nextIdx < ranges.length) {
							const idx = nextIdx++;
							await downloadRangeWithRetry(ranges[idx]!);
						}
					})(),
				);
			}
			await Promise.all(tasks);
			await fh.sync().catch(() => {});
		} catch (error) {
			firstAttempt.dispose();
			rmSync(destPath, { force: true });
			throw error;
		} finally {
			await fh.close().catch(() => {});
		}

		emitProgress(true);
		const digest = hashAlgorithm ? await computeFileHash(destPath, hashAlgorithm, hashEncoding) : null;
		return { size: totalBytes, digest };
	}

	// Single-stream path with stall watchdog + automatic retry/resume
	const headerTotal = Number(firstRes.headers.get("content-length") ?? 0);
	if (Number.isFinite(headerTotal) && headerTotal > 0) totalBytes = headerTotal;
	let currentRes: Response | null = firstRes;
	let currentAttempt: ReturnType<typeof createAttemptSignal> | null = firstAttempt;
	let supportsRange = (firstRes.headers.get("accept-ranges") ?? "").toLowerCase().includes("bytes");

	for (let attempt = 0; attempt <= maxRetriesPerChunk; attempt++) {
		try {
			if (!currentRes) {
				currentAttempt = createAttemptSignal(signal, stallTimeoutMs);
				const headers = supportsRange && transferred > 0 ? { range: `bytes=${transferred}-` } : undefined;
				const res = await fetchImpl(url, {
					redirect: "follow",
					signal: currentAttempt.signal,
					headers,
				});
				if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
				if (res.status === 200 && transferred > 0) {
					// Server does not support range resume; restart cleanly from 0
					transferred = 0;
				}
				supportsRange = res.status === 206 || (res.headers.get("accept-ranges") ?? "").toLowerCase().includes("bytes");
				currentAttempt.bump();
				currentRes = res;
			}

			const body = Readable.fromWeb(
				currentRes.body! as unknown as import("node:stream/web").ReadableStream<Uint8Array>,
			);
			const hash = hashAlgorithm && transferred === 0 ? createHash(hashAlgorithm) : null;
			body.on("data", (chunk: Buffer) => {
				currentAttempt?.bump();
				transferred += chunk.length;
				hash?.update(chunk);
				emitProgress();
			});
			const flags = transferred > 0 && currentRes.status === 206 ? "a" : "w";
			await pipeline(body, createWriteStream(destPath, { flags, mode: 0o600 }), {
				signal: currentAttempt!.signal,
			});
			currentAttempt?.dispose();
			currentAttempt = null;
			currentRes = null;
			emitProgress(true);
			const digest = hash
				? hash.digest(hashEncoding)
				: hashAlgorithm
					? await computeFileHash(destPath, hashAlgorithm, hashEncoding)
					: null;
			return { size: transferred, digest };
		} catch (error) {
			const stalled = currentAttempt?.didStall() ?? false;
			currentAttempt?.dispose();
			currentAttempt = null;
			currentRes = null;
			if (isUserAbort(signal) || (!stalled && isNonRetryableHttpError(error)) || attempt >= maxRetriesPerChunk) {
				rmSync(destPath, { force: true });
				throw stalled && !isUserAbort(signal) ? new Error(`download stalled after ${stallTimeoutMs}ms`) : error;
			}
			await sleepWithAbort(200 * (attempt + 1), signal);
		}
	}

	rmSync(destPath, { force: true });
	throw new Error("download failed after retries");
}

async function downloadWithFallbackRetries(options: ResilientDownloadOptions): Promise<ResilientDownloadResult> {
	const retries = options.maxRetriesPerChunk ?? DEFAULT_MAX_RETRIES;
	let lastError: unknown;
	for (let attempt = 1; attempt <= retries; attempt++) {
		await sleepWithAbort(200 * attempt, options.signal);
		try {
			return await downloadFileResilient({ ...options, maxRetriesPerChunk: Math.max(1, retries - attempt) });
		} catch (err) {
			lastError = err;
			if (isUserAbort(options.signal) || isNonRetryableHttpError(err)) throw err;
		}
	}
	throw lastError;
}
