import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSessionTrash, resetSessionTrashForTests } from "./session-trash.js";
import { SubagentLedger } from "./subagent-ledger.js";
import { scanHistory } from "./domains/history/list.js";
import { deleteProjectSessions, deleteSession } from "./app/session-delete.js";
import { purgeTrashedSession, trashSession } from "./app/session-trash-ops.js";
import { createPromptEntry } from "./app/prompt-entry.js";
import { createPluginHost } from "../../plugin-host.js";
import { guardPluginFacade } from "../../plugin-facade.js";
import { Conversation, ConversationRegistry } from "./kernel/conversation/index.js";
import type { ConversationId } from "./contracts/ids.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

async function writeTranscript(
	file: string,
	opts: { id: string; cwd: string; title: string; mtimeMs?: number; parentFile?: string },
): Promise<void> {
	await mkdir(join(file, ".."), { recursive: true });
	const header = {
		type: "session",
		id: opts.id,
		cwd: opts.cwd,
		timestamp: new Date(opts.mtimeMs ?? Date.now()).toISOString(),
		...(opts.parentFile ? { subagentLink: { parentSessionFile: opts.parentFile } } : {}),
	};
	const msg = {
		type: "message",
		id: "m1",
		timestamp: new Date(opts.mtimeMs ?? Date.now()).toISOString(),
		message: { role: "user", content: opts.title },
	};
	await writeFile(file, `${JSON.stringify(header)}\n${JSON.stringify(msg)}\n`, "utf8");
	if (opts.mtimeMs !== undefined) {
		const { utimes } = await import("node:fs/promises");
		const t = new Date(opts.mtimeMs);
		await utimes(file, t, t);
	}
}

afterEach(async () => {
	resetSessionTrashForTests();
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeConv(id: string, opts: { cwd: string; title: string; sessionFile: string }): Conversation {
	return new Conversation({
		id: id as ConversationId,
		clientId: "c1",
		kind: "main" as any,
		cwd: opts.cwd,
		title: opts.title,
		sessionFile: opts.sessionFile,
		createdAt: 1000,
	});
}

describe("SessionTrashStore & host-owned session trash (#1291)", () => {
	it("persists trashed state across host restarts and survives subagent ledger pruning", async () => {
		const dataDir = await makeTempDir("keel-trash-data-");
		const store = getSessionTrash(dataDir);
		await store.ready();
		await store.trash({ sessionFile: "/tmp/s1.jsonl", title: "S1", cwd: "/proj", provenance: "agent:self-close" });
		expect(store.isTrashed("/tmp/s1.jsonl")).toBe(true);

		// Simulate subagent ledger pruning past maxRuns
		const ledger = new SubagentLedger(dataDir, { maxRuns: 1 });
		await ledger.ready();
		ledger.upsert({ runId: "r1", cwd: "/proj", state: "done", finishedAt: 2 } as any);
		ledger.upsert({ runId: "r2", cwd: "/proj", state: "done", finishedAt: 4 } as any);
		await new Promise((r) => setTimeout(r, 50));
		expect(store.isTrashed("/tmp/s1.jsonl")).toBe(true);

		// Simulate host restart
		resetSessionTrashForTests();
		const reloaded = getSessionTrash(dataDir);
		await reloaded.ready();
		expect(reloaded.isTrashed("/tmp/s1.jsonl")).toBe(true);
		expect(reloaded.get("/tmp/s1.jsonl")?.provenance).toBe("agent:self-close");
	});

	it("scanHistory filters hiddenFiles before limit/total and excludes direct children of hidden parents", async () => {
		const root = await makeTempDir("keel-trash-hist-");
		const cwd = "/proj/a";
		const f1 = join(root, "2026-01-01_s1.jsonl");
		const f2 = join(root, "2026-01-02_s2.jsonl");
		const f3 = join(root, "2026-01-03_s3.jsonl");
		await writeTranscript(f1, { id: "s1", cwd, title: "Oldest", mtimeMs: 1000 });
		await writeTranscript(f2, { id: "s2", cwd, title: "Middle", mtimeMs: 2000 });
		await writeTranscript(f3, { id: "s3", cwd, title: "Newest", mtimeMs: 3000 });

		// Nothing trashed -> unchanged
		const baseline = await scanHistory({ root, limit: 1 });
		expect(baseline.entries.map((e) => e.id)).toEqual(["s3"]);
		expect(baseline.total).toBe(3);

		// Hide newest -> limit=1 returns next older visible file (s2), total=2 (hasMore=true)
		const store = getSessionTrash(await makeTempDir("keel-trash-d-"));
		await store.trash({ sessionFile: f3, cwd, title: "Newest" });
		const filtered = await scanHistory({ root, limit: 1, hiddenFiles: store.hiddenFileKeys() });
		expect(filtered.entries.map((e) => e.id)).toEqual(["s2"]);
		expect(filtered.total).toBe(2);

		// Restore -> s3 returns in mtime order
		await store.restore(f3);
		const restored = await scanHistory({ root, limit: 1, hiddenFiles: store.hiddenFileKeys() });
		expect(restored.entries.map((e) => e.id)).toEqual(["s3"]);
		expect(restored.total).toBe(3);
	});

	it("refuses trashing a running conversation and leaves it visible", async () => {
		const dataDir = await makeTempDir("keel-trash-run-");
		const root = await makeTempDir("keel-trash-run-sess-");
		const file = join(root, "s-run.jsonl");
		await writeTranscript(file, { id: "s-run", cwd: "/proj", title: "Running" });

		const registry = new ConversationRegistry<Conversation>();
		const conv = makeConv("c-run", { cwd: "/proj", title: "Running", sessionFile: file });
		registry.add(conv);

		const sent: unknown[] = [];
		const res = await trashSession(
			{
				registry,
				transport: () => ({ send: (m) => sent.push(m), isClosed: () => false }),
				historyScanFor: () => ({ root }),
				historyState: () => new Map(),
				createBlankConversation: () => {},
				isAllowedPath: () => true,
				isBackgroundActive: () => true,
				now: () => Date.now(),
				refreshSessions: async () => {},
				dataDir,
			},
			file,
		);
		expect(res.ok).toBe(false);
		expect(res.error).toBe("running");
		expect(getSessionTrash(dataDir).isTrashed(file)).toBe(false);
	});

	it("purge unlinks transcript + .bak and refuses paths outside session roots; deleteProjectSessions purges trashed too", async () => {
		const dataDir = await makeTempDir("keel-trash-purge-");
		const root = await makeTempDir("keel-trash-purge-sess-");
		const cwd = "/proj/purge";
		const f1 = join(root, "s1.jsonl");
		const f2 = join(root, "s2.jsonl");
		await writeTranscript(f1, { id: "s1", cwd, title: "One", mtimeMs: 1000 });
		await writeFile(`${f1}.bak`, "bak", "utf8");
		await writeTranscript(f2, { id: "s2", cwd, title: "Two", mtimeMs: 2000 });

		const registry = new ConversationRegistry<Conversation>();
		const deps = {
			registry,
			transport: () => ({ send: () => {}, isClosed: () => false }),
			historyScanFor: () => ({ root }),
			historyState: () => new Map(),
			switchSessionTo: async () => {},
			createBlankConversation: () => {},
			isAllowedPath: (p: string) => p.startsWith(root),
			now: () => Date.now(),
			refreshSessions: async () => {},
			dataDir,
		};

		await trashSession(deps, f1);
		expect(getSessionTrash(dataDir).isTrashed(f1)).toBe(true);

		// Purge outside session roots is refused
		await purgeTrashedSession(deps, "/etc/passwd");
		expect(getSessionTrash(dataDir).isTrashed(f1)).toBe(true);

		// Purge trashed f1 unlinks transcript + .bak and clears trash record
		await purgeTrashedSession(deps, f1);
		expect(existsSync(f1)).toBe(false);
		expect(existsSync(`${f1}.bak`)).toBe(false);
		expect(getSessionTrash(dataDir).isTrashed(f1)).toBe(false);

		// Trash f2, then deleteProjectSessions purges f2 and clears its trash record
		await trashSession(deps, f2);
		expect(getSessionTrash(dataDir).isTrashed(f2)).toBe(true);
		await deleteProjectSessions(deps, cwd);
		expect(existsSync(f2)).toBe(false);
		expect(getSessionTrash(dataDir).isTrashed(f2)).toBe(false);
	});

	it("deleting active session while next-newest is trashed switches to next visible session, never into trash", async () => {
		const dataDir = await makeTempDir("keel-trash-next-");
		const root = await makeTempDir("keel-trash-next-sess-");
		const cwd = "/proj/next";
		const fOld = join(root, "old.jsonl");
		const fTrashed = join(root, "trashed.jsonl");
		const fActive = join(root, "active.jsonl");
		await writeTranscript(fOld, { id: "old", cwd, title: "Old", mtimeMs: 1000 });
		await writeTranscript(fTrashed, { id: "trashed", cwd, title: "Trashed", mtimeMs: 2000 });
		await writeTranscript(fActive, { id: "active", cwd, title: "Active", mtimeMs: 3000 });

		await getSessionTrash(dataDir).trash({ sessionFile: fTrashed, cwd, title: "Trashed" });

		const registry = new ConversationRegistry<Conversation>();
		const activeConv = makeConv("c-active", { cwd, title: "Active", sessionFile: fActive });
		registry.add(activeConv);
		registry.activate(activeConv.id);

		const switchedTo: string[] = [];
		await deleteSession(
			{
				registry,
				transport: () => ({ send: () => {}, isClosed: () => false }),
				historyScanFor: () => ({ root }),
				historyState: () => new Map(),
				switchSessionTo: async (p) => {
					switchedTo.push(p);
				},
				createBlankConversation: () => {},
				isAllowedPath: () => true,
				now: () => Date.now(),
				refreshSessions: async () => {},
				dataDir,
			},
			fActive,
		);
		expect(switchedTo).toEqual([fOld]);
	});

	it("restore-on-use restores trashed session on new user message", async () => {
		const dataDir = await makeTempDir("keel-trash-use-");
		const file = join(await makeTempDir("keel-trash-use-s-"), "s.jsonl");
		await getSessionTrash(dataDir).trash({ sessionFile: file, cwd: "/proj", title: "S" });

		const registry = new ConversationRegistry<Conversation>();
		const conv = makeConv("c-use", { cwd: "/proj", title: "S", sessionFile: file });
		registry.add(conv);
		registry.activate(conv.id);

		const entry = createPromptEntry({
			clientId: "c1",
			registry,
			isDisposed: () => false,
			transport: { send: () => {}, isClosed: () => false },
			publisher: { flush: () => {} } as any,
			pushConversations: () => {},
			feedTurn: vi.fn(async () => ({ ok: true })),
			createConversation: () => conv,
			workspace: () => ({}) as any,
			setModel: async () => {},
			setThinking: () => {},
			setPlanMode: async () => {},
			planModeOf: () => false,
			refreshSessions: async () => {},
			clientSettings: () => ({}) as any,
			getLang: () => "en",
			restoreTrashedSession: async (sessionFile) => {
				await getSessionTrash(dataDir).restore(sessionFile);
			},
		});

		await entry.submit("hello");
		expect(getSessionTrash(dataDir).isTrashed(file)).toBe(false);
	});

	it("plugin surface gates sessions.trash by permission and active state", async () => {
		const dataDir = await makeTempDir("keel-trash-plug-");
		const sessionsRoot = await makeTempDir("keel-trash-plug-sess-");
		const prevAgentDir = process.env.PI_CODING_AGENT_SESSION_DIR;
		process.env.PI_CODING_AGENT_SESSION_DIR = sessionsRoot;
		try {
			const file = join(sessionsRoot, "proj", "s.jsonl");
			await writeTranscript(file, { id: "s", cwd: "/proj", title: "Plug" });

			const makeManager = () =>
				({
					inboxFor: () => ({
						claim: () => ({ ok: true }),
						list: () => [],
						get: () => null,
						update: () => {},
						complete: () => {},
						fail: () => {},
					}),
					workItemsFor: () => ({ create: () => ({}), list: () => [], get: () => null, update: () => {} }),
					deliveryFor: () => ({ deliver: async () => ({ ok: true }) }),
				}) as any;
			// Without permission -> refused
			const noPermHost = createPluginHost({
				info: { id: "p1", name: "p1", version: "1.0.0", permissions: [] } as any,
				dataDir,
				manager: makeManager(),
				can: () => false,
				canRead: () => false,
				canWrite: () => false,
				getMemoryService: () => ({}) as any,
			} as any);
			await expect(noPermHost.sessions!.trash.list()).rejects.toThrow(/sessions\.trash/);
			await expect(noPermHost.sessions!.trash.trash({ path: file })).resolves.toMatchObject({ ok: false });

			// With permission -> list/trash/restore/purge work; when disposed -> refused
			let active = true;
			const permHost = guardPluginFacade(
				createPluginHost({
					info: { id: "p2", name: "p2", version: "1.0.0", permissions: ["sessions.trash"] } as any,
					dataDir,
					manager: makeManager(),
					can: (fam: string) => active && fam === "sessions.trash",
					canRead: () => false,
					canWrite: () => false,
					getMemoryService: () => ({}) as any,
				} as any),
				{ isCurrent: () => active },
			);

			await expect(permHost.sessions!.trash.trash({ path: file, provenance: "agent:close" })).resolves.toEqual({
				ok: true,
			});
			const listed = await permHost.sessions!.trash.list();
			expect(listed).toHaveLength(1);
			expect(listed[0]?.provenance).toBe("agent:close");

			await expect(permHost.sessions!.trash.restore(file)).resolves.toEqual({ ok: true });
			expect(await permHost.sessions!.trash.list()).toHaveLength(0);

			await permHost.sessions!.trash.trash({ path: file });
			await expect(permHost.sessions!.trash.purge(file)).resolves.toEqual({ ok: true });
			expect(existsSync(file)).toBe(false);

			// Disabled/disposed plugin -> refused
			active = false;
			await expect(permHost.sessions!.trash.trash({ path: file })).resolves.toMatchObject({ ok: false });
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
			else process.env.PI_CODING_AGENT_SESSION_DIR = prevAgentDir;
		}
	});
});
