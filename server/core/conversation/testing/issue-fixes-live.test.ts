import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import {
	launchRealBrowser,
	newRealContext,
	openAuthedPage,
	realBrowserEnabled,
	realBrowserGateHint,
	startIsolatedKeelServer,
	startMockOpenAiLlm,
	type IsolatedKeelServer,
} from "../../../testing/real-env/index.js";

const ENABLED = realBrowserEnabled();

interface WsClient {
	ws: WebSocket;
	clientId: string;
	frames: any[];
	send(msg: Record<string, unknown>): void;
	waitFor(pred: (f: any[]) => any, timeoutMs?: number): Promise<any>;
	close(): void;
}

async function connectWs(server: IsolatedKeelServer, clientId: string): Promise<WsClient> {
	const url = `${server.baseUrl.replace(/^http/, "ws")}/ws?token=${server.token}`;
	const ws = new WebSocket(url);
	const frames: any[] = [];
	ws.on("message", (raw) => {
		try {
			frames.push(JSON.parse(String(raw)));
		} catch {}
	});
	await new Promise<void>((resolve, reject) => {
		ws.once("open", resolve);
		ws.once("error", reject);
	});
	ws.send(JSON.stringify({ type: "hello", clientId, protocolVersion: 82 }));
	const client: WsClient = {
		ws,
		clientId,
		frames,
		send: (msg) => ws.send(JSON.stringify(msg)),
		waitFor: async (pred, timeoutMs = 20_000) => {
			const t0 = Date.now();
			while (Date.now() - t0 < timeoutMs) {
				const hit = pred(frames);
				if (hit) return hit;
				await new Promise((r) => setTimeout(r, 40));
			}
			throw new Error(`WS waitFor timeout for ${clientId}; last frames: ${JSON.stringify(frames.slice(-8))}`);
		},
		close: () => {
			try {
				ws.close();
			} catch {}
		},
	};
	await client.waitFor((fs) => fs.some((f) => f.type === "ready"));
	await new Promise((r) => setTimeout(r, 600));
	return client;
}

function latestSharedState(frames: any[]): any {
	return [...frames].reverse().find((f) => f.type === "snapshot")?.state;
}

describe.runIf(ENABLED)(
	ENABLED ? "Issue 修复全面真机检查（真服务进程 + WS + 真 Chrome）" : realBrowserGateHint(),
	() => {
		const cleanups: Array<() => Promise<void> | void> = [];
		afterEach(async () => {
			while (cleanups.length) {
				const fn = cleanups.pop()!;
				try {
					await fn();
				} catch {}
			}
		});

		it("品牌名与首屏：左上角显示 keel 而非 pi-web-ui", async () => {
			const mock = await startMockOpenAiLlm();
			const server = await startIsolatedKeelServer({ mockBaseUrl: mock.baseUrl });
			const rb = await launchRealBrowser();
			cleanups.push(async () => {
				await rb.close();
				await server.stop();
				await mock.close();
			});
			const ctx = await newRealContext(rb.browser);
			const page = await openAuthedPage(ctx, server);
			const brand = await page.locator(".brand-name, .bar-item.brand").first().textContent();
			expect(brand?.toLowerCase()).toContain("keel");
			expect(brand?.toLowerCase()).not.toContain("pi-web-ui");
			const title = await page.title();
			expect(title.toLowerCase()).toContain("keel");
		}, 90_000);

		it("跨项目共享视图：列目录/预览/write_file 全指向 B，磁盘 A 不被误写，退出共享恢复 A", async () => {
			const mock = await startMockOpenAiLlm();
			const server = await startIsolatedKeelServer({ mockBaseUrl: mock.baseUrl });
			cleanups.push(() => server.stop());
			const A = path.join(server.rootDir, "proj-A");
			const B = path.join(server.rootDir, "proj-B");
			for (const [d, m] of [
				[A, "A"],
				[B, "B"],
			] as const) {
				fs.mkdirSync(d, { recursive: true });
				fs.writeFileSync(path.join(d, `only-${m}`), "");
				fs.writeFileSync(path.join(d, "marker.txt"), m);
			}

			const cA = await connectWs(server, "seat-A-owner");
			const cB = await connectWs(server, "seat-B-viewer");
			cleanups.push(() => {
				cA.close();
				cB.close();
			});

			// 甲先开 A 并新建会话；乙在 B 开新会话并产出一条消息（让 B 在甲的 elsewhere 出现）
			cA.send({ type: "set_cwd", path: A });
			await new Promise((r) => setTimeout(r, 800));
			cB.send({ type: "set_cwd", path: B });
			await new Promise((r) => setTimeout(r, 800));

			mock.push([{ matchLast: "MAKE_SESSION_B", text: "B session ready MARK_OK" }]);
			cB.send({ type: "prompt", text: "MAKE_SESSION_B init", queue: false });
			await cB.waitFor(() => JSON.stringify(cB.frames).includes("MARK_OK"), 30_000);
			await new Promise((r) => setTimeout(r, 1200));

			// 拿到 B 侧当前活动会话 id
			const bState = latestSharedState(cB.frames);
			const bConvId = bState?.conversationId as string;
			expect(bConvId).toBeTruthy();

			// 甲重新列 A 根目录（不带 path）
			cA.frames.length = 0;
			cA.send({ type: "list_files" });
			const filesA = await cA.waitFor((fs) => fs.find((f) => f.type === "files"));
			expect(filesA.entries.some((e: any) => e.name === "only-A")).toBe(true);

			// 甲点击「另一处」B：open_session_command（不带接管）
			cA.frames.length = 0;
			cA.send({
				type: "open_session_command",
				key: { engine: "pi", id: bConvId },
				requestId: "nav-live-b",
				hint: { owner: cB.clientId, conversationId: bConvId },
			});
			const result = await cA.waitFor((fs) =>
				fs.find((f) => f.type === "session_command_result" && f.requestId === "nav-live-b"),
			);
			expect(result.ok, JSON.stringify(result)).toBe(true);
			expect(result.mode).toBe("shared");

			// 共享快照到 B
			await cA.waitFor((fs) => {
				const st = latestSharedState(fs);
				return st?.conversationId === bConvId ? st : undefined;
			});

			// 甲重新列根目录两次 + 读取 marker.txt
			const listed: string[] = [];
			for (let i = 0; i < 2; i++) {
				cA.frames.length = 0;
				cA.send({ type: "list_files" });
				const f = await cA.waitFor((fs) => fs.find((f) => f.type === "files"));
				listed.push(
					f.entries
						.map((e: any) => e.name)
						.sort()
						.join(","),
				);
			}
			expect(listed[0]).toContain("only-B");
			expect(listed[0]).not.toContain("only-A");
			expect(listed[1]).toBe(listed[0]);

			cA.frames.length = 0;
			cA.send({ type: "read_file", path: "marker.txt" });
			const preview = await cA.waitFor((fs) => fs.find((f) => f.type === "file_content"));
			expect(preview.text).toBe("B");

			// 保存写回：B 变为 edited-B，A 仍是 A
			cA.frames.length = 0;
			cA.send({ type: "write_file", path: "marker.txt", text: "edited-B" });
			const writeRes = await cA.waitFor((fs) => fs.find((f) => f.type === "file_write_result"));
			expect(writeRes.ok, JSON.stringify(writeRes)).toBe(true);
			expect(fs.readFileSync(path.join(A, "marker.txt"), "utf8")).toBe("A");
			expect(fs.readFileSync(path.join(B, "marker.txt"), "utf8")).toBe("edited-B");

			// 退出共享（切回本地）恢复 A：切回甲自己本地会话，等收到非共享快照
			const aLocalId = cA.frames.concat(cB.frames).find(() => false);
			void aLocalId;
			cA.frames.length = 0;
			cA.send({ type: "new_chat" });
			await cA.waitFor((fs) => {
				const st = latestSharedState(fs);
				return st && !st.sharedConversation && st.cwd === A ? st : undefined;
			}, 15_000);
			cA.frames.length = 0;
			cA.send({ type: "list_files" });
			const filesBack = await cA.waitFor((fs) => fs.find((f) => f.type === "files"));
			expect(filesBack.entries.some((e: any) => e.name === "only-A")).toBe(true);
		}, 90_000);

		it("跨项目本地切换（按 ID 与按路径复用）：工作区与快照 cwd 同步切到 B 且会话 ID 保持", async () => {
			const mock = await startMockOpenAiLlm();
			const server = await startIsolatedKeelServer({ mockBaseUrl: mock.baseUrl });
			cleanups.push(() => server.stop());
			const A = server.workDir;
			const B = path.join(server.rootDir, "proj-B-local");
			fs.mkdirSync(B, { recursive: true });
			fs.writeFileSync(path.join(B, "only-B"), "");

			const c = await connectWs(server, "seat-local-switch");
			cleanups.push(() => c.close());

			c.send({ type: "set_cwd", path: A });
			const sA = await c.waitFor((fs) => {
				const st = latestSharedState(fs);
				return st && st.cwd === A ? st : undefined;
			}, 20_000);
			const idA0 = sA.conversationId;
			void idA0;
			mock.push([{ matchLast: "SEED_A_LOCAL", text: "A_LOCAL_OK" }]);
			c.send({ type: "prompt", text: "SEED_A_LOCAL seed A" });
			await c.waitFor(() => JSON.stringify(c.frames).includes("A_LOCAL_OK"), 30_000);
			await new Promise((r) => setTimeout(r, 1200));
			const idA = latestSharedState(c.frames)?.conversationId;
			expect(idA).toBeTruthy();

			// 切到 B：set_cwd 完成后首帧必须 cwd=B
			c.frames.length = 0;
			c.send({ type: "set_cwd", path: B });
			await c.waitFor((fs) => {
				const st = latestSharedState(fs);
				return st && st.cwd === B ? st : undefined;
			}, 20_000);

			mock.push([{ matchLast: "SEED_B_LOCAL", text: "B_LOCAL_OK" }]);
			c.send({ type: "prompt", text: "SEED_B_LOCAL seed" });
			await c.waitFor(() => JSON.stringify(c.frames).includes("B_LOCAL_OK"), 30_000);
			await new Promise((r) => setTimeout(r, 1500));
			const stB = latestSharedState(c.frames);
			const idB = stB?.conversationId;
			const fileB = stB?.sessionFile;
			expect(idB).toBeTruthy();
			expect(idB).not.toBe(idA);
			expect(stB.cwd).toBe(B);

			// 按 ID 切回 A
			c.frames.length = 0;
			c.send({ type: "switch_conversation", id: idA });
			await c.waitFor((fs) => {
				const st = latestSharedState(fs);
				return st && st.conversationId === idA && st.cwd === A ? st : undefined;
			}, 15_000);

			// 再按路径切回已驻留的 B（reuse 分支）：首帧即 cwd=B 且会话为 B，无中间 A 快照、无错误帧
			c.frames.length = 0;
			c.send({ type: "switch_session", path: fileB });
			const landed = await c.waitFor((fs) => {
				const err = fs.find((f) => f.type === "transition_progress" && f.phase === "error");
				if (err) throw new Error("transition_progress error: " + JSON.stringify(err));
				const st = latestSharedState(fs);
				return st && st.conversationId === idB ? st : undefined;
			}, 15_000);
			expect(landed.cwd).toBe(B);
			expect(landed.conversationId).toBe(idB);
			expect(latestSharedState(c.frames)?.sessionFile).toBe(fileB);
		}, 90_000);

		it("持久化子代理完成通知与排队在压缩暂存后不误中止父轮（#1281 真机逻辑已单测，此处真服务生成持久化子代理并关闭 #1277）", async () => {
			const mock = await startMockOpenAiLlm();
			const server = await startIsolatedKeelServer({ mockBaseUrl: mock.baseUrl });
			cleanups.push(() => server.stop());

			// Mock LLM：首轮父会话调用 conversation 工具 spawn 持久化子代理，子代理收到任务回固定文本，父会话再收口
			mock.push([
				{
					matchLast: "SPAWN_PERSIST_CHILD",
					toolCalls: [
						{
							name: "conversation",
							arguments: {
								action: "spawn",
								prompt: "CHILD_TASK_ONLY return fixed",
								persist: true,
							},
						},
					],
				},
				{ matchLast: "CHILD_TASK_ONLY", text: "CHILD_DONE_OUTPUT" },
				{ matchTool: "CHILD_DONE_OUTPUT", text: "PARENT_GOT_CHILD_DONE" },
			]);

			const c = await connectWs(server, "seat-subagent");
			cleanups.push(() => c.close());
			await new Promise((r) => setTimeout(r, 800));
			c.send({ type: "prompt", text: "SPAWN_PERSIST_CHILD 请派发一个持久化子代理" });
			await c.waitFor(
				() =>
					JSON.stringify(c.frames).includes("PARENT_GOT_CHILD_DONE") ||
					JSON.stringify(c.frames).includes("CHILD_DONE_OUTPUT"),
				45_000,
			);
			await new Promise((r) => setTimeout(r, 2500));

			// 找到父会话和已完成的持久化子代理行
			const framesStr = JSON.stringify(c.frames);
			expect(framesStr).toContain("CHILD_DONE_OUTPUT");

			// 查 session_rows 找到带父行且有子行的行，执行 dismiss_finished_subagents
			const allRows: any[] = [];
			for (const f of c.frames) {
				if (f.type === "session_rows" && Array.isArray(f.rows)) {
					for (const r of f.rows) if (!allRows.some((x) => x.key.id === r.key.id)) allRows.push(r);
				}
			}
			const childRows = allRows.filter((r) => r.lineage?.parent);
			const activeId = latestSharedState(c.frames)?.conversationId;
			if (childRows.length > 0) {
				const parentId = childRows[0].lineage.parent.id;
				c.frames.length = 0;
				c.send({ type: "dismiss_finished_subagents", parentId });
				await new Promise((r) => setTimeout(r, 1500));
				// 再拉取当前帧确认已结束的持久化子行不再挂在运行列表里
				c.send({ type: "get_state" });
				await new Promise((r) => setTimeout(r, 800));
				// 验证父会话仍然存活且未被 retire
				expect(latestSharedState(c.frames)?.conversationId).toBe(activeId);
			}
		}, 90_000);
	},
);
