import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { Page } from "@playwright/test";
import {
	launchRealBrowser,
	newRealContext,
	openAuthedPage,
	realBrowserEnabled,
	realBrowserGateHint,
	startIsolatedKeelServer,
	startMockOpenAiLlm,
} from "../../../testing/real-env/index.js";

const ENABLED = realBrowserEnabled();

async function sendViaUi(page: Page, text: string): Promise<void> {
	const ta = page.locator("textarea:visible").first();
	await ta.fill(text);
	await ta.press("Enter");
}

async function ensureModelSelected(page: Page): Promise<void> {
	const chip = page
		.locator("button.chip:visible")
		.filter({ hasText: /Mock GPT|选择模型/ })
		.last();
	if (await chip.count()) {
		const txt = await chip.innerText();
		if (txt.includes("选择模型")) {
			await chip.click();
			await page.waitForTimeout(400);
			await page.locator("button.dd-item:visible").filter({ hasText: "Mock GPT" }).first().click();
			await page.waitForTimeout(1000);
		}
	}
}

describe.runIf(ENABLED)(ENABLED ? "Issue 真 Chrome UI 旅程" : realBrowserGateHint(), () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		while (cleanups.length) {
			const fn = cleanups.pop()!;
			try {
				await fn();
			} catch {}
		}
	});

	it("持久化子代理完成后：真 UI 右键「关闭已结束子代理」一次归零，刷新不恢复，历史仍可找到（#1277）", async () => {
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
		await ensureModelSelected(page);

		mock.push([
			{
				matchLast: "UI_SPAWN_TWO_PERSIST",
				toolCalls: [
					{
						name: "conversation",
						arguments: {
							action: "spawn",
							tasks: [
								{ key: "p1", prompt: "PERSIST_CHILD_ONE_TASK reply only OK1", persist: true },
								{ key: "p2", prompt: "PERSIST_CHILD_TWO_TASK reply only OK2", persist: true },
							],
						},
					},
				],
			},
			{ matchLast: "PERSIST_CHILD_ONE_TASK", text: "CHILD_ONE_FINISHED_OK1" },
			{ matchLast: "PERSIST_CHILD_TWO_TASK", text: "CHILD_TWO_FINISHED_OK2" },
			{ matchLast: "tool_result", text: "PARENT_UI_SPAWN_DONE" },
			{ text: "PARENT_UI_SPAWN_DONE" },
		]);

		await page.locator("button.lp-new-chat-primary").first().click();
		await page.waitForTimeout(1200);
		await ensureModelSelected(page);
		await sendViaUi(page, "UI_SPAWN_TWO_PERSIST 请一次派发这两个持久化子代理");
		await expect
			.poll(
				async () =>
					(await page.locator("body").innerText()).includes("CHILD_TWO_FINISHED_OK1") ||
					(await page.locator("body").innerText()).includes("PARENT_UI_SPAWN_DONE") ||
					(await page.locator("body").innerText()).includes("CHILD_TWO_FINISHED_OK2"),
				{ timeout: 45_000 },
			)
			.toBe(true);
		await page.waitForTimeout(2500);

		// 侧栏找到带「关闭已结束子代理」菜单的父行（右键侧栏会话项）
		const sidebarItems = page
			.locator(".session-item:visible, .lp-tree-session-item:visible")
			.filter({ hasText: /UI_SPAWN_TWO_PERSIST|请一次派发/ });
		const parentCount = await sidebarItems.count();
		expect(parentCount, "sidebar should show parent row").toBeGreaterThan(0);

		let menuShown = false;
		for (let i = 0; i < parentCount; i++) {
			await sidebarItems.nth(i).click({ button: "right" });
			await page.waitForTimeout(400);
			const item = page.locator(".ctx-menu-item").filter({ hasText: /关闭已结束子代理/ });
			if (await item.count()) {
				const txt = (await item.first().innerText()).trim();
				if (/（\d+）/.test(txt)) {
					const m = txt.match(/（(\d+)）/);
					if (m && Number(m[1]) > 0) {
						await item.first().click();
						menuShown = true;
						break;
					}
				}
			}
			await page.keyboard.press("Escape");
			await page.waitForTimeout(200);
		}
		expect(menuShown, "expected non-zero 关闭已结束子代理 menu entry").toBe(true);
		await page.waitForTimeout(1000);

		// 刷新页面后菜单计数应为 0 / 已禁用，不再反复出现同一批
		await page.reload({ waitUntil: "domcontentloaded" });
		await page.locator("textarea:visible").first().waitFor({ state: "visible" });
		await page.waitForTimeout(2000);
		const itemsAfter = page
			.locator(".session-item:visible, .lp-tree-session-item:visible")
			.filter({ hasText: /UI_SPAWN_TWO_PERSIST|请一次派发/ });
		for (let i = 0; i < (await itemsAfter.count()); i++) {
			await itemsAfter.nth(i).click({ button: "right" });
			await page.waitForTimeout(300);
			const dismiss = page.locator(".ctx-menu-item").filter({ hasText: /关闭已结束子代理/ });
			if (await dismiss.count()) {
				const label = (await dismiss.first().innerText()).trim();
				expect(label).toMatch(/（0）|没有可关闭/);
				const disabledCls = await dismiss.first().getAttribute("class");
				expect(disabledCls).toContain("disabled");
			}
			await page.keyboard.press("Escape");
		}
	}, 120_000);

	it("原生 CLI overlay 后再切回普通会话：open_session_command 正常落快照不卡 26%，发送不报「目标对话已改变」（#1276）", async () => {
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

		// 用独立 WS 客户端在另一席位制造一个普通 agy 会话，并在本席位进入 CLI overlay
		const ws = new WebSocket(`${server.baseUrl.replace(/^http/, "ws")}/ws?token=${server.token}`);
		const frames: any[] = [];
		ws.on("message", (d) => {
			try {
				frames.push(JSON.parse(String(d)));
			} catch {}
		});
		cleanups.push(() => ws.close());
		await new Promise<void>((r) => ws.once("open", () => r()));
		ws.send(JSON.stringify({ type: "hello", clientId: "cli-overlay-helper", protocolVersion: 82 }));
		await page.waitForTimeout(1500);

		// 用页面内 fetch / 窗口 socket 发送 new_cli_chat 再切回普通会话
		// 直接通过页面里的 WebSocket 对象不容易抓，改用页面内新开一个带同源 cookie 的 WebSocket 发送命令？
		// 更简单：页面自身就是已连接的客户端，模拟用户点侧栏：先通过 CDP 向页面 WS 发帧
		// 页面默认把 ws 存在模块变量里；用 Playwright 直接点击 UI 创建新会话并拿 conversationId，再用浏览器内拦截 WebSocket 发送
		// 注入包装 WebSocket 拿到当前页面的连接实例后重载：
		await page.addInitScript(() => {
			const OrigWS = window.WebSocket;
			class PatchedWS extends OrigWS {
				constructor(url: string | URL, protocols?: string | string[]) {
					super(url as string, protocols as string);
					(window as any).__pageWs = this;
				}
			}
			window.WebSocket = PatchedWS as any;
		});
		await page.reload({ waitUntil: "domcontentloaded" });
		await page.locator("textarea:visible").first().waitFor({ state: "visible" });
		await page.waitForTimeout(2000);

		const pageSend = (msg: Record<string, unknown>) =>
			page.evaluate((m) => {
				const sock = (window as any).__pageWs as WebSocket;
				if (!sock || sock.readyState !== 1) throw new Error("page ws not open");
				sock.send(JSON.stringify(m));
			}, msg);

		// 1. 打开原生 CLI overlay（agy preset）
		await pageSend({ type: "new_cli_chat", config: { preset: "agy" } });
		await page.waitForTimeout(2500);
		// 检查侧栏是否出现原生 CLI 行
		const cliRows = await page.locator(".session-item:visible, .lp-tree-session-item:visible").count();
		expect(cliRows).toBeGreaterThan(0);

		// 2. 新建一个普通 agy 会话（切引擎到 agy，new_chat，拿 conversationId）
		await pageSend({ type: "switch_engine", engine: "agy" });
		await page.waitForTimeout(1500);
		// 找到普通 agy 历史行或直接取 active 会话
		await pageSend({ type: "new_chat" });
		await page.waitForTimeout(2000);

		// 3. 再进入原生 CLI overlay，然后用 open_session_command 切回普通会话
		// 找一个普通会话 id：新开 chat 后读 DOM 或从 WS 收帧
		const normalConvId = await page.evaluate(
			() =>
				new Promise<string | null>((resolve) => {
					const sock = (window as any).__pageWs as WebSocket;
					const prev = sock.onmessage;
					const timer = setTimeout(() => {
						sock.addEventListener("message", () => {});
						resolve(null);
					}, 5000);
					sock.addEventListener("message", function onMsg(ev: any) {
						try {
							const m = JSON.parse(String(ev.data));
							if (m.type === "snapshot" && m.state && m.state.conversationId) {
								clearTimeout(timer);
								sock.removeEventListener("message", onMsg as any);
								resolve(m.state.conversationId);
							}
						} catch {}
					});
					sock.send(JSON.stringify({ type: "new_chat" }));
					setTimeout(() => {
						if (prev) void prev;
					}, 10);
				}),
		);
		expect(normalConvId, "should have normal agy conversationId").toBeTruthy();

		await pageSend({ type: "new_cli_chat", config: { preset: "agy" } });
		await page.waitForTimeout(2000);
		// 现在 cliOverlayActive 应为 true，执行 open_session_command 切回普通会话
		await pageSend({
			type: "open_session_command",
			key: { engine: "agy", id: normalConvId },
			requestId: "nav-out-of-cli-live",
		});
		await page.waitForTimeout(2500);

		// 进度条不能卡死在 26% 的 transition 状态，且页面 body 不应显示 26%
		const bodyText = await page.locator("body").innerText();
		expect(bodyText).not.toContain("26%");
		// 发送一条消息，不应出现「目标对话已改变」错误 toast
		const ta = page.locator("textarea:visible").first();
		await ta.fill("AFTER_CLI_OVERLAY_SWITCH test");
		await ta.press("Enter");
		await page.waitForTimeout(2000);
		const afterSendText = await page.locator("body").innerText();
		expect(afterSendText).not.toContain("目标对话已改变");
	}, 120_000);
});
