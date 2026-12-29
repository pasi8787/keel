import { promises as fsPromises } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { setImmediate } from "node:timers/promises";
import { classifyTranscriptLine, type TranscriptLineMeta } from "./compaction-markers.js";

const CHUNK_BYTES = 512 * 1024;

export type TranscriptScanReason =
	"clean" | "pending-marker" | "duplicate-id" | "cycle" | "branch-order" | "unreadable";

export interface TranscriptScanResult {
	clean: boolean;
	reason: TranscriptScanReason;
}

class TranscriptScanState {
	reason: TranscriptScanReason | null = null;

	/** id → 条目下标（header 记 -1） */
	private readonly ids = new Map<string, number>();

	/** 每条目的父节点下标（-1 无父 / -2 待定，见 deferred） */
	private readonly parentIdx: number[] = [];

	private readonly hasChild: number[] = [];
	/** 前向引用（父条目还没出现）的下标；只有它们才可能成环 */
	private readonly deferred: number[] = [];
	private readonly deferredParent: (string | null)[] = [];
	private lastEntryId: string | null = null;
	private tailIndex = -1;
	private sawEntry = false;
	private headerAfterEntry = false;

	accept(line: string): boolean {
		const meta: TranscriptLineMeta = classifyTranscriptLine(line);
		if (!meta.entity || meta.id === null) return false;
		const id = meta.id;
		if (this.ids.get(id) !== undefined) {
			this.reason = "duplicate-id";
			return true;
		}
		if (meta.header) {
			this.ids.set(id, -1);
			if (this.sawEntry) this.headerAfterEntry = true;
			return false;
		}
		if (meta.marker === "pending") {
			this.reason = "pending-marker";
			return true;
		}
		this.sawEntry = true;
		const parentId = meta.parentId;
		const index = this.parentIdx.length;
		this.ids.set(id, index);
		this.hasChild.push(0);
		this.tailIndex = index;
		if (parentId === null) {
			this.parentIdx.push(-1);
		} else {
			let parentIndex = parentId === this.lastEntryId ? index - 1 : (this.ids.get(parentId) ?? -2);
			if (parentIndex === index) parentIndex = -2;
			this.parentIdx.push(parentIndex);
			if (parentIndex === -2) {
				this.deferred.push(index);
				this.deferredParent.push(parentId);
			} else if (parentIndex >= 0 && this.hasChild[parentIndex] === 0) {
				this.hasChild[parentIndex] = 1;
			}
		}
		this.lastEntryId = id;
		return false;
	}

	verdict(): TranscriptScanResult {
		if (this.reason) return { clean: false, reason: this.reason };
		if (this.headerAfterEntry) return { clean: false, reason: "branch-order" };
		const n = this.parentIdx.length;
		if (n === 0) return { clean: true, reason: "clean" };

		if (this.deferred.length > 0) {
			for (let k = 0; k < this.deferred.length; k++) {
				const parentId = this.deferredParent[k];
				const index = this.deferred[k]!;
				this.parentIdx[index] = parentId === null ? -1 : (this.ids.get(parentId) ?? -2);
			}
			this.deferred.length = 0;
			this.deferredParent.length = 0;
			this.hasChild.fill(0);
			for (let i = 0; i < n; i++) {
				const p = this.parentIdx[i]!;
				if (p >= 0) this.hasChild[p] = 1;
			}
			if (this.anyCycle()) return { clean: false, reason: "cycle" };
		}

		let leaf = -1;
		for (let i = 0; i < n; i++) {
			if (this.hasChild[i] === 1) continue;
			if (leaf >= 0) return { clean: false, reason: "branch-order" };
			leaf = i;
		}
		if (leaf === this.tailIndex) return { clean: true, reason: "clean" };
		return { clean: false, reason: "branch-order" };
	}

	/** 父节点总是先出现（无前向引用）时环不可能存在，这里只在有前向引用时跑。 */
	private anyCycle(): boolean {
		const n = this.parentIdx.length;
		const state = new Uint8Array(n);
		const walk: number[] = [];
		for (let i = 0; i < n; i++) {
			if (state[i] !== 0) continue;
			walk.length = 0;
			let cur = i;
			while (cur >= 0 && state[cur] === 0) {
				state[cur] = 1;
				walk.push(cur);
				cur = this.parentIdx[cur]!;
			}
			if (cur >= 0 && state[cur] === 1) return true;
			for (const index of walk) state[index] = 2;
		}
		return false;
	}
}

export async function scanTranscriptForRepair(filePath: string): Promise<TranscriptScanResult> {
	let fh: fsPromises.FileHandle;
	try {
		fh = await fsPromises.open(filePath, "r");
	} catch {
		return { clean: false, reason: "unreadable" };
	}
	try {
		const state = new TranscriptScanState();
		const decoder = new StringDecoder("utf8");

		let pending: string[] = [];
		let pos = 0;
		const feed = (text: string): boolean => {
			let start = 0;
			let nl: number;
			while ((nl = text.indexOf("\n", start)) !== -1) {
				const piece = text.slice(start, nl);
				const line = pending.length > 0 ? pending.join("") + piece : piece;
				pending = [];
				if (state.accept(line)) return false;
				start = nl + 1;
			}
			if (start < text.length) pending.push(text.slice(start));
			return true;
		};
		const buf = Buffer.allocUnsafe(CHUNK_BYTES);
		for (;;) {
			const { bytesRead } = await fh.read(buf, 0, CHUNK_BYTES, pos);
			if (bytesRead === 0) break;
			pos += bytesRead;
			if (!feed(decoder.write(buf.subarray(0, bytesRead)))) {
				return { clean: false, reason: state.reason as TranscriptScanReason };
			}
			await setImmediate();
		}
		feed(decoder.end());
		if (pending.length > 0) state.accept(pending.join(""));
		return state.verdict();
	} catch {
		return { clean: false, reason: "unreadable" };
	} finally {
		await fh.close().catch(() => {});
	}
}
