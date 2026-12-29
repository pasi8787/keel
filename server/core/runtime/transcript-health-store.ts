import { promises as fsPromises } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./atomic-file.js";
import { normalizePathKey } from "./projects-schema.js";

/**
 * 转录健康签名的磁盘索引。
 *
 * 打开会话时 `prepareTranscriptForOpen` 要确认「没有待修标记、尾部没有悬空工具调用」，
 * 这条结论只跟（路径 + `mtimeMs:size`）有关。内存缓存跨不了进程重启，于是重启后第一次
 * 打开每个转录都要重扫全文件；把签名落到 `dataDir/cache/transcript-health.json` 后，
 * 命中条件与内存缓存完全一致（同路径、同签名），命中即跳过扫描。
 *
 * 只记「repair 健康 与 dangling 健康 同时确认过」的签名——写入方只在两者都成立时调 `remember`。
 *
 * 它是**缓存**，不是事实来源：多进程同时写会互相覆盖（丢的条目只是下次重扫一遍），
 * 索引文件坏掉/版本不符一律当空表，任何拿不准的情况都退回完整扫描而不是错判健康。
 */

interface HealthFileBody {
	v: number;
	records: Record<string, string>;
}

const HEALTH_VERSION = 1;

const SAVE_DEBOUNCE_MS = 800;

const MAX_RECORDS = 4000;

const OVERFLOW_RECORDS = 1000;

const MAX_BYTES = 2 * 1024 * 1024;

const stores = new Map<string, TranscriptHealthStore>();

export class TranscriptHealthStore {
	/** 归一化路径 → 健康签名（`mtimeMs:size`） */
	private readonly records = new Map<string, string>();
	private loaded = false;
	private loading: Promise<void> | undefined;
	private dirty = false;
	private timer: NodeJS.Timeout | null = null;

	private constructor(private readonly file: string) {}

	static open(dataDir: string | undefined): TranscriptHealthStore | undefined {
		const dir = (dataDir ?? "").trim();
		if (!dir) return undefined;
		const file = join(dir, "cache", "transcript-health.json");
		const hit = stores.get(file);
		if (hit) return hit;
		const created = new TranscriptHealthStore(file);
		stores.set(file, created);
		return created;
	}

	/** 首次调用才读盘；读不到或版本不符都当空表（宁可多扫一遍，不可错判健康）。 */
	ensureLoaded(): Promise<void> {
		if (this.loaded) return Promise.resolve();
		this.loading ??= this.load();
		return this.loading;
	}

	private async load(): Promise<void> {
		this.loaded = true;
		let raw: string;
		try {
			raw = await fsPromises.readFile(this.file, "utf8");
		} catch {
			return;
		}
		let parsed: HealthFileBody | null = null;
		try {
			parsed = JSON.parse(raw) as HealthFileBody | null;
		} catch {
			return;
		}
		if (!parsed || parsed.v !== HEALTH_VERSION || !parsed.records) return;
		for (const [path, sig] of Object.entries(parsed.records)) {
			if (typeof path !== "string" || typeof sig !== "string" || !sig) continue;
			this.records.set(normalizePathKey(path), sig);
		}
	}

	async lookup(filePath: string, sig: string): Promise<boolean> {
		await this.ensureLoaded();
		const key = normalizePathKey(filePath);
		if (this.records.get(key) !== sig) return false;
		this.records.delete(key);
		this.records.set(key, sig);
		return true;
	}

	remember(filePath: string, sig: string): void {
		const key = normalizePathKey(filePath);
		this.records.delete(key);
		this.records.set(key, sig);
		this.dirty = true;
		this.scheduleSave();
	}

	/** 转录被删掉就摘掉它的签名，别让回收后的同一路径继承旧的「健康」结论。 */
	forget(filePath: string): void {
		if (!this.records.delete(normalizePathKey(filePath))) return;
		this.dirty = true;
		this.scheduleSave();
	}

	private scheduleSave(): void {
		if (!this.dirty || this.timer) return;
		const timer = setTimeout(() => {
			if (this.timer === timer) this.timer = null;
			void this.flush();
		}, SAVE_DEBOUNCE_MS);
		timer.unref?.();
		this.timer = timer;
	}

	async flush(): Promise<void> {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (!this.dirty) return;
		this.dirty = false;
		const payload = this.serialize();
		if (payload === null) return;
		try {
			await writeAtomic(this.file, payload);
		} catch {}
	}

	private serialize(): string | null {
		// 空表也要写：否则最后一次 forget/remember 之后磁盘上留下的还是旧内容（stale 签名继续放行）。
		if (this.records.size === 0) return this.toJson([]);
		let keep = [...this.records.entries()].slice(-MAX_RECORDS);
		let text = this.toJson(keep);
		if (text.length > MAX_BYTES) {
			keep = keep.slice(-OVERFLOW_RECORDS);
			text = this.toJson(keep);
		}
		return text;
	}

	private toJson(keep: [string, string][]): string {
		const records: Record<string, string> = {};
		for (const [path, sig] of keep) records[path] = sig;
		const body: HealthFileBody = { v: HEALTH_VERSION, records };
		return `${JSON.stringify(body)}\n`;
	}
}

export function resetTranscriptHealthStoreForTest(): void {
	stores.clear();
}
