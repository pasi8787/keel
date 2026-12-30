import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { foldServerState } from "../../../testing/real-env/frames.js";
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
	ws.send(JSON.stringify({ type: "hello", clientId }));
	const client: WsClient = {
		ws,
		clientId,
		frames,
		send: (msg) => ws.send(JSON.stringify(msg)),
		waitFor: async (pred, timeoutMs = 30_000) => {
			const t0 = Date.now();
			while (Date.now() - t0 < timeoutMs) {
				const hit = pred(frames);
				if (hit) return hit;
				await new Promise((r) => setTimeout(r, 40));
			}
			throw new Error(`WS timeout ${clientId}: ${JSON.stringify(frames.slice(-8))}`);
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

function latestSnap(frames: any[]): any {
	return [...frames].reverse().find((f) => f.type === "snapshot")?.state;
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

function stageFakeSteerlessAcp(): { dir: string; cleanup: () => void } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keel-fake-acp-"));
	fs.copyFileSync(
		path.resolve("server/core/conversation/testing/fake-steerless-acp.mjs"),
		path.join(dir, "pi-acp.mjs"),
	);
	const globalShimCandidates = [
		path.join(process.env.APPDATA || "", "npm", "pi-acp.cmd"),
		path.resolve(process.execPath, "..", "pi-acp.cmd"),
	];
	const realShimPath = globalShimCandidates.find((p) => fs.existsSync(p));
	if (!realShimPath) throw new Error("pi-acp.cmd not found");
	const rawShim = fs.readFileSync(realShimPath, "utf8");
	const outShim = rawShim.replace(/"%dp0%[^"]*index\.js"/g, '"%dp0%/pi-acp.mjs"');
	fs.writeFileSync(path.join(dir, "pi-acp.cmd"), outShim);
	return {
		dir,
		cleanup: () => {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {}
		},
	};
}

async function openInstrumentedPage(ctx: any, server: IsolatedKeelServer) {
	await ctx.addInitScript(() => {
		const Orig = window.WebSocket;
		function Wrap(this: unknown, u: string | URL, p?: string | string[]) {
			const inst = p === undefined ? new Orig(u as string) : new Orig(u as string, p as string);
			(window as unknown as { __pageSock: unknown }).__pageSock = inst;
			return inst;
		}
		Wrap.prototype = Orig.prototype;
		Object.assign(Wrap, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
		window.WebSocket = Wrap as unknown as any;
	});
	const page = await openAuthedPage(ctx, server);
	const send = (msg: Record<string, unknown>) =>
		page.evaluate((m) => {
			const s = (window as unknown as { __pageSock?: WebSocket }).__pageSock;
			if (!s || s.readyState !== 1) throw new Error("page ws not open");
			s.send(JSON.stringify(m));
		}, msg);
	return { page, send };
}

describe.runIf(ENABLED)(ENABLED ? "剩余 Issue 端到端真机覆盖" : realBrowserGateHint(), () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		while (cleanups.length) {
			const fn = cleanups.pop()!;
			try {
				await fn();
			} catch {}
		}
	});

	it("#1274：steer:false 真实通用引擎在真 Chrome 中展示「排队 + 打断并发送」双按钮，Alt+Enter 排队、Enter 打断发送", async () => {
		const fakeAcp = stageFakeSteerlessAcp();
		cleanups.push(() => fakeAcp.cleanup());
		const mock = await startMockOpenAiLlm();
		const server = await startIsolatedKeelServer({
			mockBaseUrl: mock.baseUrl,
			env: { PATH: `${fakeAcp.dir}${path.delimiter}${process.env.PATH ?? ""}`, FAKE_ACP_LOG: `${fakeAcp.dir}/acp.log` },
		});
		const rb = await launchRealBrowser();
		cleanups.push(async () => {
			await rb.close();
			await server.stop();
			await mock.close();
		});
		const ctx = await newRealContext(rb.browser);
		const { page, send: pageSend } = await openInstrumentedPage(ctx, server);

		await pageSend({ type: "switch_engine", engine: "pi-acp" });
		await page.waitForTimeout(3500);

		const ta = page.locator("textarea:visible").first();
		// 预热一轮使 ACP initialize 完成并发布 steer: false
		await ta.fill("WARMUP_INIT");
		await ta.press("Enter");
		await expect
			.poll(async () => (await page.locator("body").innerText()).includes("REPLY_OK:WARMUP_INIT"), { timeout: 30_000 })
			.toBe(true);
		await page.waitForTimeout(1200);

		// 发慢流：输入框填入排队消息后应同时展示「排队」和「打断并发送」两颗按钮
		await ta.fill("SLOW_STREAM 慢流");
		await ta.press("Enter");
		await expect.poll(() => ta.inputValue()).not.toBe("SLOW_STREAM 慢流");

		await ta.fill("QUEUED_BY_ALT 排队的消息");
		const queueBtn = page.locator(".split-send .split-queue");
		const secondBtn = page.locator(".split-send .split-steer");
		await queueBtn.waitFor({ state: "visible", timeout: 15_000 });
		await secondBtn.waitFor({ state: "visible", timeout: 10_000 });
		expect(await secondBtn.getAttribute("aria-label")).toContain("打断并发送");

		// Alt+Enter 排队（不中断慢流）
		await ta.press("Alt+Enter");
		await page.waitForTimeout(700);
		expect(await ta.inputValue()).toBe("");

		// 再填一条并按 Enter 打断重发：新消息立即执行，不必等 21 秒的慢流结束
		await ta.fill("INTERRUPT_NOW 打断重发");
		await ta.press("Enter");
		await expect
			.poll(async () => (await page.locator("body").innerText()).includes("REPLY_OK:INTERRUPT_NOW"), {
				timeout: 15_000,
			})
			.toBe(true);
		await expect
			.poll(async () => (await page.locator("body").innerText()).includes("REPLY_OK:QUEUED_BY_ALT"), {
				timeout: 20_000,
			})
			.toBe(true);
	}, 120_000);

	it("#1275：席位 A 后台跑长流，席位 B 真 Chrome 打开共享视图并切走，侧栏不误报完成（未读列表不含该会话）", async () => {
		const fakeAcp = stageFakeSteerlessAcp();
		cleanups.push(() => fakeAcp.cleanup());
		const mock = await startMockOpenAiLlm();
		const server = await startIsolatedKeelServer({
			mockBaseUrl: mock.baseUrl,
			env: { PATH: `${fakeAcp.dir}${path.delimiter}${process.env.PATH ?? ""}`, FAKE_ACP_LOG: `${fakeAcp.dir}/acp.log` },
		});
		const rb = await launchRealBrowser();
		cleanups.push(async () => {
			await rb.close();
			await server.stop();
			await mock.close();
		});

		const cA = await connectWs(server, "seat-A-acp-owner");
		cleanups.push(() => cA.close());
		cA.send({ type: "switch_engine", engine: "pi-acp" });
		await new Promise((r) => setTimeout(r, 4000));
		cA.send({ type: "prompt", text: "WARM_ACP_INIT", queue: false });
		try {
			await cA.waitFor(() => JSON.stringify(cA.frames).includes("REPLY_OK:WARM_ACP"), 15_000);
		} catch (e) {
			console.error(
				"FAKE ACP LOG:",
				fs.existsSync(fakeAcp.dir + "/acp.log") ? fs.readFileSync(fakeAcp.dir + "/acp.log", "utf8") : "NO LOG FILE",
			);
			console.error(
				"cA NON-HB FRAMES:",
				JSON.stringify(
					cA.frames
						.filter(
							(f) =>
								f.type !== "heartbeat" && f.type !== "session_rows" && f.type !== "projects" && f.type !== "models",
						)
						.slice(-6)
						.map(
							(f) =>
								f.type +
								(f.assistantMessageEvent
									? JSON.stringify(f.assistantMessageEvent).slice(0, 120)
									: f.text
										? f.text
										: f.state
											? "msgs=" + JSON.stringify(f.state.messages).slice(0, 400)
											: JSON.stringify(f).slice(0, 150)),
						),
				),
			);
			throw e;
		}
		await new Promise((r) => setTimeout(r, 1200));

		cA.send({ type: "prompt", text: "SLOW_STREAM 后台长任务", queue: false });
		await cA.waitFor(() => foldServerState(cA.frames)?.isStreaming === true, 20_000);
		const convA = foldServerState(cA.frames)?.conversationId as string;
		expect(convA).toBeTruthy();

		const ctx = await newRealContext(rb.browser);
		const { page, send: pageSend } = await openInstrumentedPage(ctx, server);
		await page.evaluate(() => {
			const s = (window as unknown as { __pageSock?: WebSocket }).__pageSock!;
			(window as unknown as { __sawSharedStreaming?: boolean }).__sawSharedStreaming = false;
			s.addEventListener("message", (ev: any) => {
				try {
					const m = JSON.parse(String(ev.data));
					if (m.type === "snapshot" && m.state?.sharedConversation && m.state?.isStreaming === true) {
						(window as unknown as { __sawSharedStreaming?: boolean }).__sawSharedStreaming = true;
					}
				} catch {}
			});
		});
		await pageSend({
			type: "open_session_command",
			key: { engine: "pi-acp", id: convA },
			mode: "shared",
			requestId: "nav-shared-1275",
			hint: { owner: cA.clientId, conversationId: convA },
		});
		await waitUntil(
			() =>
				page.evaluate(() => Boolean((window as unknown as { __sawSharedStreaming?: boolean }).__sawSharedStreaming)),
			20_000,
			"B sees shared streaming snapshot",
		);

		// 流式仍在进行时切走
		expect(foldServerState(cA.frames)?.isStreaming).toBe(true);
		await pageSend({ type: "new_chat" });
		await page.waitForTimeout(2500);

		// 1. A 的长任务仍在后台运行（未被打断）
		expect(foldServerState(cA.frames)?.isStreaming).toBe(true);
		// 2. 未读完成列表里不含 A 的会话（无误报完成标记）
		const unreadRaw = await page.evaluate(() => sessionStorage.getItem("pi.unread_conversations") ?? "[]");
		const unreadIds = (JSON.parse(unreadRaw) as Array<{ id?: string } | string>).map((u) =>
			typeof u === "string" ? u : (u.id ?? ""),
		);
		expect(unreadIds).not.toContain(convA);
	}, 90_000);
});
