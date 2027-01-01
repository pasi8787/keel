import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { downloadFileResilient } from "./chunked-download.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-chunked-dl-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("downloadFileResilient", () => {
	it("uses concurrent Range chunks when server returns 206 and retries a transiently failed chunk", async () => {
		const payload = Buffer.alloc(3 * 1024 * 1024);
		for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
		const expectedSha256 = createHash("sha256").update(payload).digest("hex");

		const rangeRequests: string[] = [];
		let failedOnce = false;

		const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			const range = headers.get("range") ?? "";
			rangeRequests.push(range);
			const match = /^bytes=(\d+)-(\d+)$/.exec(range);
			if (!match) {
				return new Response(payload, {
					status: 200,
					headers: { "content-length": String(payload.length) },
				});
			}
			const start = Number.parseInt(match[1]!, 10);
			const end = Number.parseInt(match[2]!, 10);
			if (start > 0 && !failedOnce) {
				failedOnce = true;
				return new Response("transient error", { status: 503 });
			}
			const slice = payload.subarray(start, end + 1);
			return new Response(slice, {
				status: 206,
				headers: {
					"content-range": `bytes ${start}-${end}/${payload.length}`,
					"content-length": String(slice.length),
				},
			});
		}) as typeof fetch;

		const dir = makeTempDir();
		const destPath = join(dir, "runtime.tar.zst");
		const result = await downloadFileResilient({
			url: "https://example.com/runtime.tar.zst",
			destPath,
			expectedSize: payload.length,
			hashAlgorithm: "sha256",
			hashEncoding: "hex",
			concurrency: 4,
			minChunkedSize: 1024 * 1024,
			fetchImpl,
		});

		expect(result.size).toBe(payload.length);
		expect(result.digest).toBe(expectedSha256);
		expect(readFileSync(destPath).equals(payload)).toBe(true);
		expect(rangeRequests.length).toBeGreaterThanOrEqual(3);
	});

	it("falls back seamlessly to single-stream when server returns 200", async () => {
		const payload = Buffer.from("single-stream-fallback-payload");
		const expectedSha256 = createHash("sha256").update(payload).digest("hex");

		const fetchImpl = (async () => {
			return new Response(payload, {
				status: 200,
				headers: { "content-length": String(payload.length) },
			});
		}) as typeof fetch;

		const dir = makeTempDir();
		const destPath = join(dir, "small.bin");
		const result = await downloadFileResilient({
			url: "https://example.com/small.bin",
			destPath,
			hashAlgorithm: "sha256",
			hashEncoding: "hex",
			fetchImpl,
		});

		expect(result.size).toBe(payload.length);
		expect(result.digest).toBe(expectedSha256);
		expect(readFileSync(destPath).equals(payload)).toBe(true);
	});

	it("aborts stalled connections via stallTimeoutMs and resumes cleanly", async () => {
		const payload = Buffer.from("resumed-after-stall-watchdog-triggered");
		const expectedSha256 = createHash("sha256").update(payload).digest("hex");
		let attempts = 0;

		const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
			attempts += 1;
			if (attempts === 1) {
				// Simulate a hung stream that stalls before sending any bytes
				const hungStream = new ReadableStream<Uint8Array>({
					start(controller) {
						init?.signal?.addEventListener("abort", () => {
							try {
								controller.error(new Error("aborted"));
							} catch {}
						});
					},
				});
				return new Response(hungStream, {
					status: 200,
					headers: { "content-length": String(payload.length) },
				});
			}
			return new Response(payload, {
				status: 200,
				headers: { "content-length": String(payload.length) },
			});
		}) as typeof fetch;

		const dir = makeTempDir();
		const destPath = join(dir, "stalled.bin");
		const result = await downloadFileResilient({
			url: "https://example.com/stalled.bin",
			destPath,
			hashAlgorithm: "sha256",
			hashEncoding: "hex",
			// 看门狗窗口要留够：CI/并行跑全量时事件循环会被压住，60ms 会把「第二趟正常响应」
			// 也误判成卡死，于是 attempts 变成 3（用例本意是「卡一次、重试一次」）。
			stallTimeoutMs: 300,
			maxRetriesPerChunk: 2,
			fetchImpl,
		});

		expect(attempts).toBe(2);
		expect(result.size).toBe(payload.length);
		expect(result.digest).toBe(expectedSha256);
		expect(readFileSync(destPath).equals(payload)).toBe(true);
	});

	it("retries when the watchdog aborts a fully silent stream (pipeline surfaces AbortError)", async () => {
		const payload = Buffer.from("resumed-after-silent-stream-abort");
		const expectedSha256 = createHash("sha256").update(payload).digest("hex");
		let attempts = 0;

		const fetchImpl = (async () => {
			attempts += 1;
			if (attempts === 1) {
				// 既不吐字节也不响应 signal 的流：唯一会让它结束的就是看门狗 abort，
				// 而 Node 的 pipeline 此时抛的是 AbortError（message 不含 stall 字样）。
				return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
					status: 200,
					headers: { "content-length": String(payload.length) },
				});
			}
			return new Response(payload, {
				status: 200,
				headers: { "content-length": String(payload.length) },
			});
		}) as typeof fetch;

		const dir = makeTempDir();
		const destPath = join(dir, "silent.bin");
		const result = await downloadFileResilient({
			url: "https://example.com/silent.bin",
			destPath,
			hashAlgorithm: "sha256",
			hashEncoding: "hex",
			stallTimeoutMs: 300,
			maxRetriesPerChunk: 1,
			fetchImpl,
		});

		expect(attempts).toBe(2);
		expect(result.size).toBe(payload.length);
		expect(result.digest).toBe(expectedSha256);
		expect(readFileSync(destPath).equals(payload)).toBe(true);
	});

	it("still surfaces a user abort as an abort instead of a stall", async () => {
		const controller = new AbortController();
		const fetchImpl = (async () => {
			setTimeout(() => controller.abort(), 5);
			return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
				status: 200,
				headers: { "content-length": "1024" },
			});
		}) as typeof fetch;

		const dir = makeTempDir();
		await expect(
			downloadFileResilient({
				url: "https://example.com/user-abort.bin",
				destPath: join(dir, "user-abort.bin"),
				stallTimeoutMs: 5_000,
				signal: controller.signal,
				fetchImpl,
			}),
		).rejects.not.toThrow(/stalled/);
	});
});
