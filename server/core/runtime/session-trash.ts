import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "./atomic-file.js";
import { normalizePathKey } from "./projects-schema.js";

export interface SessionTrashRecord {
	sessionFile: string;
	pathKey: string;
	trashedAt: number;
	title?: string;
	cwd?: string;
	provenance?: string;
}

export interface TrashSessionInput {
	sessionFile: string;
	title?: string;
	cwd?: string;
	provenance?: string;
	trashedAt?: number;
}

function safeHashKey(pathKey: string): string {
	return createHash("sha256").update(pathKey).digest("hex").slice(0, 32);
}

function normalizeRecord(raw: unknown): SessionTrashRecord | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	const sessionFile = typeof obj.sessionFile === "string" ? obj.sessionFile.trim() : "";
	const trashedAt = typeof obj.trashedAt === "number" && Number.isFinite(obj.trashedAt) ? obj.trashedAt : 0;
	if (!sessionFile || trashedAt <= 0) return null;
	const pathKey =
		typeof obj.pathKey === "string" && obj.pathKey.trim() ? obj.pathKey.trim() : normalizePathKey(sessionFile);
	if (!pathKey) return null;
	return {
		sessionFile,
		pathKey,
		trashedAt,
		...(typeof obj.title === "string" && obj.title.trim() ? { title: obj.title.trim() } : {}),
		...(typeof obj.cwd === "string" && obj.cwd.trim() ? { cwd: obj.cwd.trim() } : {}),
		...(typeof obj.provenance === "string" && obj.provenance.trim() ? { provenance: obj.provenance.trim() } : {}),
	};
}

/**
 * Host-owned persistent store for trashed sessions (`<dataDir>/session-trash`).
 *
 * Keyed by `normalizePathKey(sessionFile)` with one atomic `status.json` per trashed
 * session. Never prunes or evicts entries silently.
 */
export class SessionTrashStore {
	readonly root: string;
	private readonly records = new Map<string, SessionTrashRecord>();
	private readonly queues = new Map<string, Promise<void>>();
	private readyPromise?: Promise<void>;

	constructor(dataDir: string) {
		this.root = join(dataDir, "session-trash");
	}

	private entryDir(pathKey: string): string {
		return join(this.root, safeHashKey(pathKey));
	}

	private statusPath(pathKey: string): string {
		return join(this.entryDir(pathKey), "status.json");
	}

	ready(): Promise<void> {
		this.readyPromise ??= this.load();
		return this.readyPromise;
	}

	private async load(): Promise<void> {
		let entries: string[] = [];
		try {
			entries = await readdir(this.root);
		} catch {
			return;
		}
		for (const entry of entries) {
			try {
				const raw = await readFile(join(this.root, entry, "status.json"), "utf8");
				const rec = normalizeRecord(JSON.parse(raw));
				if (!rec) continue;
				this.records.set(rec.pathKey, rec);
			} catch {}
		}
	}

	private enqueue(pathKey: string, task: () => Promise<void>): Promise<void> {
		const prev = this.queues.get(pathKey) ?? Promise.resolve();
		const next = prev.then(task).catch(() => {});
		this.queues.set(pathKey, next);
		void next.then(() => {
			if (this.queues.get(pathKey) === next) this.queues.delete(pathKey);
		});
		return next;
	}

	isTrashed(sessionFile: string): boolean {
		const key = normalizePathKey(sessionFile);
		return Boolean(key && this.records.has(key));
	}

	get(sessionFile: string): SessionTrashRecord | undefined {
		const key = normalizePathKey(sessionFile);
		return key ? this.records.get(key) : undefined;
	}

	list(): SessionTrashRecord[] {
		return [...this.records.values()].sort((a, b) => b.trashedAt - a.trashedAt);
	}

	hiddenFileKeys(): ReadonlySet<string> {
		return new Set(this.records.keys());
	}

	async trash(input: TrashSessionInput): Promise<SessionTrashRecord> {
		await this.ready();
		const pathKey = normalizePathKey(input.sessionFile);
		if (!pathKey) {
			throw new Error("SessionTrashStore.trash requires a valid sessionFile");
		}
		const existing = this.records.get(pathKey);
		const record: SessionTrashRecord = {
			sessionFile: input.sessionFile,
			pathKey,
			trashedAt: input.trashedAt ?? existing?.trashedAt ?? Date.now(),
			...(input.title?.trim() ? { title: input.title.trim() } : existing?.title ? { title: existing.title } : {}),
			...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : existing?.cwd ? { cwd: existing.cwd } : {}),
			...(input.provenance?.trim()
				? { provenance: input.provenance.trim() }
				: existing?.provenance
					? { provenance: existing.provenance }
					: {}),
		};
		this.records.set(pathKey, record);
		await this.enqueue(pathKey, async () => {
			await mkdir(this.entryDir(pathKey), { recursive: true });
			await writeAtomic(this.statusPath(pathKey), `${JSON.stringify(record, null, 2)}\n`);
		});
		return record;
	}

	async restore(sessionFile: string): Promise<boolean> {
		await this.ready();
		const pathKey = normalizePathKey(sessionFile);
		if (!pathKey) return false;
		const existed = this.records.delete(pathKey);
		await this.enqueue(pathKey, async () => {
			await rm(this.entryDir(pathKey), { recursive: true, force: true });
		});
		return existed;
	}

	async clear(sessionFile: string): Promise<boolean> {
		return this.restore(sessionFile);
	}
}

const stores = new Map<string, SessionTrashStore>();

export function getSessionTrash(dataDir: string): SessionTrashStore {
	const key = normalizePathKey(dataDir) || dataDir;
	let store = stores.get(key);
	if (!store) {
		store = new SessionTrashStore(dataDir);
		stores.set(key, store);
	}
	return store;
}

export function resetSessionTrashForTests(): void {
	stores.clear();
}
