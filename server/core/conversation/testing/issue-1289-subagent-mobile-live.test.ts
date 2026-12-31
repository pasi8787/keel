import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "@playwright/test";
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
	type MockOpenAiServer,
} from "../../../testing/real-env/index.js";

const ENABLED = realBrowserEnabled();

describe.runIf(ENABLED)(
	ENABLED ? "真机 B 档：#1289 停靠栏插件菜单 + pi 子代理关闭清屏 + 手机端触控按钮" : realBrowserGateHint(),
	() => {
		let mock: MockOpenAiServer;
		let server: IsolatedKeelServer;
		let browser: Browser;
		let ctx: BrowserContext;
		let page: Page;

		beforeAll(async () => {
			mock = await startMockOpenAiLlm();
			server = await startIsolatedKeelServer({ mockBaseUrl: mock.baseUrl });
			browser = (await launchRealBrowser()).browser;
			ctx = await newRealContext(browser);
			page = await openAuthedPage(ctx, server);
		}, 90_000);

		afterAll(async () => {
			await browser?.close().catch(() => {});
			if (mock) await mock.close();
			if (server) await server.stop();
		}, 60_000);

		it("停靠栏中的 host:plugins 按钮打开插件菜单而非设置弹窗（#1289）", async () => {
			// 通过页面内 WS 把 host:plugins 放到左侧停靠栏
			const dockBtn = page.locator('.side-dock-left [aria-haspopup="menu"]');
			if ((await dockBtn.count()) === 0) {
				const wsUrl = `${server.baseUrl.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(server.token)}`;
				await new Promise<void>((resolve, reject) => {
					const ws = new WebSocket(wsUrl);
					let sent = false;
					ws.on("open", () => {
						ws.send(JSON.stringify({ type: "hello", clientId: "e2e-setup", protocolVersion: 82 }));
					});
					ws.on("message", () => {
						if (sent) return;
						sent = true;
						ws.send(JSON.stringify({ type: "set_settings", uiLayout: { slots: { "host:plugins": "sidebar.left" } } }));
						setTimeout(() => {
							ws.close();
							resolve();
						}, 400);
					});
					ws.on("error", reject);
				});
				await page.reload({ waitUntil: "domcontentloaded" });
				await page.waitForTimeout(800);
			}

			const pluginDockBtn = page.locator('.side-dock-left [data-bar-item="host:plugins"]').first();
			await expect.poll(async () => await pluginDockBtn.count()).toBeGreaterThan(0);
			await pluginDockBtn.click();
			await page.waitForTimeout(300);

			// 应该弹出插件菜单，且不应打开设置弹窗
			await expect
				.poll(async () => await page.locator(".plugin-menu-popup, .dd-menu, [role='menu']").count())
				.toBeGreaterThan(0);
			const settingsTitle = await page.locator(".modal-title, .settings-modal").count();
			expect(settingsTitle).toBe(0);
		}, 30_000);

		it("手机端（hover: none / pointer: coarse）：子会话删除按钮可见且计数胶囊不与铅笔按钮重叠", async () => {
			const touchCtx = await browser.newContext({
				viewport: { width: 390, height: 844 },
				hasTouch: true,
				isMobile: true,
			});
			try {
				const touchPage = await openAuthedPage(touchCtx, server);
				// 注入一个带子会话与计数胶囊的 DOM 片段验证真实渲染计算样式（不依赖 LLM 跑完子代理）
				const check = await touchPage.evaluate(() => {
					const host = document.createElement("div");
					host.className = "lp-panel";
					host.innerHTML = `
						<div class="lp-project-tree-children">
							<div class="lp-row lp-has-kids">
								<button type="button" class="session-item">
									<div class="conv-title-row">
										<span class="conv-title-text">父会话</span>
										<span class="conv-meta-zone">
											<span role="button" class="subagents-toggle-badge">▶ 18</span>
										</span>
									</div>
								</button>
								<button type="button" class="lp-del lp-rename">✎</button>
								<button type="button" class="lp-del">✕</button>
							</div>
							<div class="lp-row lp-sub">
								<button type="button" class="session-item">
									<div class="conv-title-row"><span class="conv-title-text">子会话</span></div>
								</button>
								<button type="button" class="lp-del lp-rename">✎</button>
								<button type="button" class="lp-del">🗑</button>
							</div>
						</div>
					`;
					document.body.appendChild(host);
					const subDel = host.querySelector(".lp-row.lp-sub .lp-del:not(.lp-rename)") as HTMLElement;
					const badge = host.querySelector(".subagents-toggle-badge") as HTMLElement;
					const rename = host.querySelector(".lp-row.lp-has-kids .lp-del.lp-rename") as HTMLElement;
					const subDelDisplay = getComputedStyle(subDel).display;
					const badgeRect = badge.getBoundingClientRect();
					const renameRect = rename.getBoundingClientRect();
					host.remove();
					return {
						subDelDisplay,
						badgeRight: badgeRect.right,
						renameLeft: renameRect.left,
					};
				});
				expect(["inline-flex", "flex"]).toContain(check.subDelDisplay);
				expect(check.badgeRight).toBeLessThanOrEqual(check.renameLeft);
			} finally {
				await touchCtx.close();
			}
		}, 30_000);
	},
);
