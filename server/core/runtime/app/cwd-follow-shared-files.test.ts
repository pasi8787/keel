import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClientRuntime } from "./client-runtime.js";
import { createHostFaces } from "./host-faces.js";
import { SharedViewerRegistry } from "./shared-conversation.js";
import { dispatchSharedConversationMessage } from "./shared-conversation-dispatch.js";
import { createCoreFiles } from "../../../core-files-adapter.js";
import { createForwarder } from "../../../modules/ws-gateway/forward.js";
import { createLocalCommands } from "../../../modules/ws-gateway/local-commands.js";

const roots: string[] = [];
afterEach(() => {
	while (roots.length) {
		const r = roots.pop()!;
		try {
			fs.rmSync(r, { recursive: true, force: true });
		} catch {}
	}
});

async function waitFor(pred: () => boolean, ms = 5000): Promise<void> {
	const t0 = Date.now();
	while (!pred()) {
		if (Date.now() - t0 > ms) throw new Error("timeout waiting condition");
		await new Promise((r) => setTimeout(r, 20));
	}
}

describe("#1282 跨项目共享与本地复用的文件根/工作区跟随", () => {
	it("共享视图：列目录/预览/write_file 全部命中目标会话 B（即使持有方已切到 C），不写坏 A，退出共享恢复 A", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwd-shared-"));
		roots.push(root);
		const A = path.join(root, "A");
		const B = path.join(root, "B");
		const C = path.join(root, "C");
		for (const d of [A, B, C]) {
			fs.mkdirSync(d, { recursive: true });
			fs.writeFileSync(path.join(d, `only-${path.basename(d)}`), "");
			fs.writeFileSync(path.join(d, "marker.txt"), path.basename(d));
		}
		const frames: any[] = [];
		const send = (msg: any) => {
			frames.push(msg);
			return true;
		};
		const take = async (type: string) => {
			await waitFor(() => frames.some((f) => f.type === type));
			const ix = frames.findIndex((f) => f.type === type);
			return frames.splice(ix, 1)[0];
		};
		const transport = { send, isClosed: () => false };
		let files: ReturnType<typeof createCoreFiles> | undefined;
		const options: any = { clock: { now: Date.now }, transport, env: () => ({}), sessions: new Map() };
		const viewer = new ClientRuntime({ ...options, clientId: "viewer", cwd: A, files: () => files } as any);
		const owner = new ClientRuntime({ ...options, clientId: "owner", cwd: B });
		viewer.createConversation({ id: "local" });
		owner.createConversation({ id: "remote", cwd: B });
		const ownerC = owner.createConversation({ id: "owner-c", cwd: C });
		// 持有方当前正在看 C（owner 的活动目录变成 C）
		owner.registry.activate(ownerC.id);
		files = createHostFaces({
			...viewer.options,
			runtime: viewer,
			files: createCoreFiles,
			isDisposed: () => false,
			langOf: () => "en",
			agentDir: root,
		} as any).files;
		(files as any)?.unwatchDir?.();
		// 为 viewer 挂上真实 sharedViewers + sharedFileScope（模拟 core-engine 装配）
		const sharedViewers = new SharedViewerRegistry();
		(viewer as any).options.sharedFileScope = () => {
			const e = sharedViewers.entry("viewer");
			if (!e) return undefined;
			const targetConv = owner.registry.get(e.conversationId);
			return targetConv?.meta.cwd ? { cwd: targetConv.meta.cwd, readOnly: e.readOnly } : undefined;
		};
		const runtimes = new Map([
			["viewer", viewer],
			["owner", owner],
		]);
		const service = {
			get: (id: string) => runtimes.get(id)?.handlers(),
			listExternalRunning: () => [{ owner: "owner", convId: "remote", sessionId: "remote" }],
			openSharedConversation: (v: string, o: string, c: string, s: any, opt: any) =>
				sharedViewers.open(v, o, c, s, runtimes, opt),
			closeSharedConversation: (v: string) => sharedViewers.close(v, runtimes),
			sharedConversationTarget: () => undefined,
			dispatchSharedConversationMessage: (v: string, m: any) =>
				dispatchSharedConversationMessage({ sharedViewers, runtimes } as any, v, m),
		} as any;
		const forward = createForwarder({
			clientId: () => "viewer",
			service,
			send,
			sendShared: send,
			wss: { clients: new Set() },
			closed: () => false,
			sharedStateStore: { getSettingsSnapshot: () => ({}) },
		} as any);
		const dispatch = createLocalCommands({
			clientId: () => "viewer",
			broker: () => null,
			service,
			send,
			clientTerminals: { handleMessage: () => false },
			attachDone: () => true,
			closed: () => false,
			dispatchToSession: forward,
		} as any);

		async function list(): Promise<string> {
			frames.length = 0;
			dispatch({ type: "list_files" } as any);
			const f = await take("files");
			return f.entries.find((e: any) => e.name.startsWith("only-")).name;
		}

		expect(await list()).toBe(`only-A`);
		dispatch({
			type: "open_session_command",
			requestId: "nav-1",
			key: { engine: "pi", id: "remote" },
			hint: { owner: "owner", conversationId: "remote" },
		} as any);
		const result = await take("session_command_result");
		expect(result.ok).toBe(true);
		expect(result.mode).toBe("shared");
		const { state } = await take("snapshot");
		expect(state.cwd).toBe(B);
		// 等共享首帧通过 sharedViewers 推来后，当前可见根为 B
		await waitFor(() => (viewer.options.sharedFileScope?.()?.cwd ?? "") === B);

		expect(await list()).toBe("only-B");
		expect(await list()).toBe("only-B");

		frames.length = 0;
		dispatch({ type: "read_file", path: "marker.txt" } as any);
		const preview = await take("file_content");
		expect(preview.text).toBe("B");

		// write_file 写入相对路径 -> B 被改，A 保持 "A"
		frames.length = 0;
		dispatch({ type: "write_file", path: "marker.txt", text: "edited-B", baseCwd: B } as any);
		const wr = await take("file_write_result");
		expect(wr.ok).toBe(true);
		expect(fs.readFileSync(path.join(A, "marker.txt"), "utf8")).toBe("A");
		expect(fs.readFileSync(path.join(B, "marker.txt"), "utf8")).toBe("edited-B");

		// 打开文件后切回 A，保存携带旧 baseCwd=B -> 拒绝写入，草稿不落到 A
		service.closeSharedConversation("viewer");
		await waitFor(() => !viewer.options.sharedFileScope?.());
		frames.length = 0;
		dispatch({ type: "write_file", path: "marker.txt", text: "stale-draft", baseCwd: B } as any);
		const wr2 = await take("file_write_result");
		expect(wr2.ok).toBe(false);
		expect(fs.readFileSync(path.join(A, "marker.txt"), "utf8")).toBe("A");
		expect(fs.readFileSync(path.join(B, "marker.txt"), "utf8")).toBe("edited-B");
		expect(await list()).toBe("only-A");
		(files as any)?.unwatchDir?.();
	});

	it("只读共享视图：文件写操作拒绝且不修改磁盘", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwd-ro-"));
		roots.push(root);
		const A = path.join(root, "A");
		const B = path.join(root, "B");
		for (const d of [A, B]) {
			fs.mkdirSync(d, { recursive: true });
			fs.writeFileSync(path.join(d, "marker.txt"), path.basename(d));
		}
		const frames: any[] = [];
		let files: any;
		const viewer = new ClientRuntime({
			clock: { now: Date.now },
			transport: { send: (m: any) => (frames.push(m), true), isClosed: () => false },
			env: () => ({}),
			clientId: "v",
			cwd: A,
			sessions: new Map(),
			files: () => files,
		} as any);
		viewer.createConversation({ id: "local", cwd: A });
		(viewer as any).options = { ...viewer.options, sharedFileScope: () => ({ cwd: B, readOnly: true }) };
		files = createHostFaces({
			clock: { now: Date.now },
			transport: { send: (m: any) => frames.push(m), isClosed: () => false },
			runtime: viewer,
			sessions: { get: () => undefined } as any,
			files: createCoreFiles,
			isDisposed: () => false,
			langOf: () => "en",
			agentDir: root,
		} as any).files;
		await files.writeFile("marker.txt", "HACK");
		expect(fs.readFileSync(path.join(A, "marker.txt"), "utf8")).toBe("A");
		expect(fs.readFileSync(path.join(B, "marker.txt"), "utf8")).toBe("B");
		expect(frames.some((m) => m.type === "file_write_result" && m.ok === false)).toBe(true);
		(files as any)?.unwatchDir?.();
	});

	it("本地按路径切换：fresh / reuse / reuse-warm / direct / same 均切到 B 工作区且保持所选会话", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwd-local-"));
		roots.push(root);
		const A = path.join(root, "A");
		const B = path.join(root, "B");
		fs.mkdirSync(A);
		fs.mkdirSync(B);
		const sent: any[] = [];
		const options = {
			clock: { now: Date.now },
			transport: { send: (m: any) => (sent.push(m), true), isClosed: () => false },
			env: () => ({}),
			sessions: { get: () => undefined, ensure: async () => ({}), close: () => {} },
		};
		for (const mode of ["fresh", "reuse", "reuse-warm", "direct", "same"]) {
			sent.length = 0;
			const target = mode === "same" ? A : B;
			const pathFile = path.join(root, `history-${mode}.jsonl`);
			fs.writeFileSync(
				pathFile,
				JSON.stringify({ type: "session", id: `history-${mode}`, version: 3, cwd: target }) + "\n",
			);
			const store = {
				dataDir: root,
				getWorkspaceRoots: () => [],
				getSettingsSnapshot: () => ({ openRecentSessionOnProjectSwitch: false }),
			};
			const rt = new ClientRuntime({
				...options,
				clientId: `local-${mode}`,
				cwd: A,
				stateStore: () => store,
				files: () => undefined,
			} as any);
			if (mode !== "fresh") rt.createConversation({ id: `history-${mode}`, cwd: target, sessionFile: pathFile });
			rt.createConversation({ id: `start-${mode}`, cwd: A });
			if (mode === "reuse-warm") rt.surface().workspace();
			const h = rt.handlers();
			if (mode === "direct") await h.switchConversation(`history-${mode}`);
			else await h.switchSession(pathFile);
			await new Promise((r) => setTimeout(r, 50));
			const snaps = sent.filter((f) => f.type === "snapshot");
			const first = snaps[0]?.state;
			expect(first, `${mode} first snapshot`).toBeTruthy();
			expect(first.cwd, `${mode} first snapshot cwd`).toBe(target);
			const active = rt.registry.activeConv();
			expect(active?.meta.cwd).toBe(target);
			expect(active?.meta.sessionFile).toBe(pathFile);
			expect(rt.handlers().cwd).toBe(target);
		}
	});
});
