import { afterEach, describe, expect, it } from "vitest";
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

/**
 * #1278 + #1279 严格双客户端真机验证（真服务进程 + 真 Chrome + 真实 Pi 持久化子代理）。
 * 运行：先 npm run build，再 KEEL_E2E=1 npx vitest run server/core/conversation/testing/issue-1278-1279-live.test.ts
 */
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
	const ws = new WebSocket(`${server.baseUrl.replace(/^http/, "ws")}/ws?token=${server.token}`);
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
	ws.send(JSON.stringify({ type: "hello", clientId }));
	const c: WsClient = {
		ws,
		clientId,
		frames,
		send: (m) => ws.send(JSON.stringify(m)),
		waitFor: async (pred, timeoutMs = 30_000) => {
			const t0 = Date.now();
			while (Date.now() - t0 < timeoutMs) {
				const hit = pred(frames);
				if (hit) return hit;
				await new Promise((r) => setTimeout(r, 40));
			}
			throw new Error(`WS timeout ${clientId}`);
		},
		close: () => {
			try {
				ws.close();
			} catch {}
		},
	};
	await c.waitFor((fs) => fs.some((f) => f.type === "ready"));
	await new Promise((r) => setTimeout(r, 500));
	return c;
}

async function waitUntil(
	pred: () => boolean | Promise<boolean>,
	timeoutMs = 25_000,
	label = "condition",
): Promise<void> {
	const t0 = Date.now();
	while (Date.now() - t0 < timeoutMs) {
		if (await pred()) return;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`timeout waiting: ${label}`);
}

/** 取客户端最新一帧 session_rows 的 rows。 */
function latestRows(c: WsClient): any[] {
	const f = [...c.frames].reverse().find((x) => x.type === "session_rows" && Array.isArray(x.rows));
	return f?.rows ?? [];
}

function liveKids(c: WsClient, pKey: string): any[] {
	return latestRows(c).filter((r) => r.lineage?.parent?.id === pKey && r.activity?.streaming === true);
}
function allKids(c: WsClient, pKey: string): any[] {
	return latestRows(c).filter((r) => r.lineage?.parent?.id === pKey);
}
function findKid(c: WsClient, pKey: string, prefix: string): any {
	return allKids(c, pKey).find((r) => String(r.title ?? "").includes(prefix));
}

describe.runIf(ENABLED)(ENABLED ? "#1278 #1279 跨席位持久化子代理真机验证" : realBrowserGateHint(), () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		while (cleanups.length) {
			const fn = cleanups.pop()!;
			try {
				await fn();
			} catch {}
		}
	});

	it("B 未收录历史即挂对父子层级（#1279）；可写共享/接管后只清理已结束子代理，范围不符与只读拒绝（#1278）", async () => {
		const mock = await startMockOpenAiLlm();
		const server = await startIsolatedKeelServer({ mockBaseUrl: mock.baseUrl });
		const rb = await launchRealBrowser();
		cleanups.push(async () => {
			await rb.close();
			await server.stop();
			await mock.close();
		});

		const cA = await connectWs(server, "clientA-owner");
		cleanups.push(() => cA.close());

		// 子会话首轮 user 之后会被注入 turn-context 等消息，故用 initialUser 匹配子任务 prompt。
		mock.push([
			{
				initialUser: "LIVE_CHILD_TASK_1279",
				nonStream: true,
				toolCalls: [{ name: "bash", arguments: { command: 'node -e "setTimeout(()=>{},120000)"' } }],
			},
			{
				initialUser: "LIVE_CHILD_TASK_1279",
				toolCalls: [{ name: "bash", arguments: { command: 'node -e "setTimeout(()=>{},120000)"' } }],
			},
			{ initialUser: "DONE_CHILD_TASK_1279", nonStream: true, text: "DONE_CHILD_FINISHED_1279", sticky: true },
			{ initialUser: "DONE_CHILD_TASK_1279", text: "DONE_CHILD_FINISHED_1279", sticky: true },
			{ matchTool: "task(s)", nonStream: true, text: "PARENT_LAUNCH_DONE_1278", sticky: true },
			{ matchTool: "task(s)", text: "PARENT_LAUNCH_DONE_1278", sticky: true },
			{
				matchLast: "PARENT_SPAWN_MIXED_1278",
				toolCalls: [
					{
						name: "conversation",
						arguments: {
							action: "spawn",
							tasks: [
								{ key: "done-child", prompt: "DONE_CHILD_TASK_1279", persist: true },
								{ key: "live-child", prompt: "LIVE_CHILD_TASK_1279", persist: true },
							],
						},
					},
				],
			},
		]);

		cA.send({ type: "prompt", text: "PARENT_SPAWN_MIXED_1278 派发混合子代理" });

		// 等父轮结束，且 done-child 已完成、live-child 仍在 running（streaming）。
		const parentRowInitial = await cA.waitFor(
			() =>
				latestRows(cA).find(
					(r) =>
						!r.lineage?.parent &&
						(String(r.title ?? "").includes("PARENT_SPAWN_MIXED_1278") ||
							String(r.firstMessage ?? "").includes("PARENT_SPAWN_MIXED_1278")),
				),
			30_000,
		);
		const parentKeyId = parentRowInitial.key.id as string;
		await waitUntil(
			() => {
				const p = latestRows(cA).find((r) => r.key.id === parentKeyId);
				return (
					!p?.activity?.streaming &&
					findKid(cA, parentKeyId, "DONE_CHILD") &&
					findKid(cA, parentKeyId, "LIVE_CHILD")?.activity?.streaming === true
				);
			},
			45_000,
			"parent finished, done-child finished, live-child running",
		);
		await new Promise((r) => setTimeout(r, 2000));

		const doneKeyId = findKid(cA, parentKeyId, "DONE_CHILD").key.id as string;
		const liveKeyId = findKid(cA, parentKeyId, "LIVE_CHILD").key.id as string;
		expect(liveKids(cA, parentKeyId).map((r) => r.key.id)).toEqual([liveKeyId]);

		// B 席位新连接：历史扫描尚未收录 A 刚创建的持久化子会话转录。
		const cB = await connectWs(server, "clientB-viewer");
		cleanups.push(() => cB.close());

		// #1279：B 端收到的行里，2 个子行（含持久化子代理）直接挂在父行下，childCount 正确。
		await waitUntil(
			() => {
				const p = latestRows(cB).find((r) => r.key.id === parentKeyId);
				if (!p) return false;
				return allKids(cB, parentKeyId).length >= 2;
			},
			20_000,
			"#1279 B sees persistent children nested under parent immediately",
		);
		expect(latestRows(cB).find((r) => r.key.id === parentKeyId)!.lineage?.childCount).toBeGreaterThanOrEqual(2);

		// B 在真 Chrome 打开共享视图，并通过页面自身的 WebSocket 发控制消息。
		const ctx2 = await newRealContext(rb.browser);
		await ctx2.addInitScript(() => {
			const Orig = window.WebSocket;
			function Wrap(this: unknown, u: string | URL, p?: string | string[]) {
				const inst = p === undefined ? new Orig(u as string) : new Orig(u as string, p as string);
				(window as any).__sock = inst;
				return inst;
			}
			Wrap.prototype = Orig.prototype;
			window.WebSocket = Wrap as any;
		});
		const pageB = await openAuthedPage(ctx2, server);
		await pageB.evaluate(() => {
			const s = (window as any).__sock;
			(window as any).__srvMsgs = [];
			s.addEventListener("message", (ev: any) => {
				try {
					const m = JSON.parse(String(ev.data));
					((window as any).__allMsgs = (window as any).__allMsgs || []).push(
						m.type + ":" + String(m.text || m.code || ""),
					);
					if (m.type === "notice" || m.type === "session_command_result")
						(window as any).__srvMsgs.push(m.text || m.error || m.type + ":" + m.ok);
				} catch {}
			});
		});
		const sendB = (m: Record<string, unknown>) =>
			pageB.evaluate((msg) => {
				(window as any).__sock.send(JSON.stringify(msg));
			}, m);

		// 1) 只读共享（readOnly: true）拒绝清理，两个子代理行都保留。
		await sendB({
			type: "open_session_command",
			key: { engine: "pi", id: parentKeyId },
			mode: "shared",
			readOnly: true,
			requestId: "open-ro-1278",
			hint: { owner: cA.clientId, conversationId: parentKeyId },
		});
		await pageB.waitForTimeout(2000);
		await sendB({ type: "dismiss_finished_subagents", parentId: parentKeyId });
		await pageB.waitForTimeout(1200);
		const msgsAfterReadOnly = (await pageB.evaluate(() => (window as any).__srvMsgs)) as string[];
		expect(msgsAfterReadOnly.some((m) => m.includes("只读"))).toBe(true);
		expect(allKids(cA, parentKeyId).length).toBe(2);
		expect(findKid(cA, parentKeyId, "DONE_CHILD")?.key.id).toBe(doneKeyId);

		// 2) 非只读共享（默认 readOnly=false）下，传不属于当前共享会话的 parentId：服务端拒绝，两个子代理都保留。
		await sendB({
			type: "open_session_command",
			key: { engine: "pi", id: parentKeyId },
			mode: "shared",
			readOnly: false,
			requestId: "open-rw-1278",
			hint: { owner: cA.clientId, conversationId: parentKeyId },
		});
		await pageB.waitForTimeout(2000);
		await sendB({ type: "dismiss_finished_subagents", parentId: "other-conv-not-shared-999" });
		await pageB.waitForTimeout(1200);
		const msgsAfterMismatch = (await pageB.evaluate(() => (window as any).__srvMsgs)) as string[];
		expect(msgsAfterMismatch.some((m) => m.includes("清理范围与当前共享会话不匹配"))).toBe(true);
		expect(allKids(cA, parentKeyId).length).toBe(2);

		// 3) B 走前端「接管控制权」对应的 open_session_command mode:"takeover"（父轮已 idle，不会中止 live-child）。
		await sendB({
			type: "open_session_command",
			key: { engine: "pi", id: parentKeyId },
			mode: "takeover",
			requestId: "takeover-1278",
			hint: { owner: cA.clientId, conversationId: parentKeyId },
		});
		await pageB.waitForTimeout(3000);
		expect(findKid(cA, parentKeyId, "LIVE_CHILD")?.activity?.streaming).toBe(true);

		// 4) B 发送匹配父会话范围（行 key.id，与前端右键菜单一致）的 dismiss_finished_subagents：
		//    已结束的 done-child 被关闭并移出运行列表（不再 streaming 且 resident=false / 不再出现在行里），
		//    运行中的 live-child 与父会话仍然存活。
		await sendB({ type: "dismiss_finished_subagents", parentId: parentKeyId });
		await waitUntil(
			() => {
				const d = findKid(cA, parentKeyId, "DONE_CHILD");
				return !d || (d.resident === false && d.activity?.streaming !== true);
			},
			15_000,
			"done-child dismissed from A running rows",
		);
		expect(findKid(cA, parentKeyId, "LIVE_CHILD")?.activity?.streaming).toBe(true);
		expect(findKid(cA, parentKeyId, "LIVE_CHILD")?.key.id).toBe(liveKeyId);
		expect(latestRows(cA).some((r) => r.key.id === parentKeyId)).toBe(true);
	}, 120_000);
});
