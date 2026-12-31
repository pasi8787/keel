import { afterEach, describe, expect, it } from "vitest";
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

async function sendSlashViaUi(page: Page, cmd: string): Promise<void> {
	const ta = page.locator("textarea:visible").first();
	await ta.fill(cmd);
	await page.waitForTimeout(200);
	await ta.press("Escape");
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

async function patchWsOnPage(page: Page): Promise<void> {
	await page.addInitScript(() => {
		const OrigWS = window.WebSocket;
		class PatchedWS extends OrigWS {
			constructor(url: string | URL, protocols?: string | string[]) {
				super(url as string, protocols as string);
				(window as any).__pageWs = this;
				const prev = (window as any).__wsFrames ?? [];
				(window as any).__wsFrames = prev;
				this.addEventListener("message", (ev) => {
					try {
						prev.push(JSON.parse(String(ev.data)));
					} catch {}
				});
			}
		}
		window.WebSocket = PatchedWS as any;
	});
	await page.reload({ waitUntil: "domcontentloaded" });
	await page.locator("textarea:visible").first().waitFor({ state: "visible" });
	await page.waitForTimeout(1200);
}

async function pageWsSend(page: Page, msg: Record<string, unknown>): Promise<void> {
	await page.evaluate((m) => {
		const sock = (window as any).__pageWs as WebSocket;
		if (!sock || sock.readyState !== 1) throw new Error("page ws not open");
		sock.send(JSON.stringify(m));
	}, msg);
}

async function pageWsFrames(page: Page): Promise<Array<Record<string, unknown>>> {
	return page.evaluate(() => ((window as any).__wsFrames ?? []) as Array<Record<string, unknown>>);
}

async function clearPageWsFrames(page: Page): Promise<void> {
	await page.evaluate(() => {
		(window as any).__wsFrames = [];
	});
}

describe.runIf(ENABLED)(ENABLED ? "Issue #1283-#1286 真 Chrome 端到端全覆盖验证" : realBrowserGateHint(), () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		while (cleanups.length) {
			const fn = cleanups.pop()!;
			try {
				await fn();
			} catch {}
		}
	});

	it("共享会话 /reload（含甲切走/接管/只读/宿主命令拦截 #1283）与任务看板状态切换/编辑/删除/只读（#1284）", async () => {
		const mock = await startMockOpenAiLlm();
		const server = await startIsolatedKeelServer({ mockBaseUrl: mock.baseUrl });
		const rb = await launchRealBrowser();
		cleanups.push(async () => {
			await rb.close();
			await server.stop();
			await mock.close();
		});

		const ownerCtx = await newRealContext(rb.browser);
		const ownerPage = await openAuthedPage(ownerCtx, server);
		await patchWsOnPage(ownerPage);
		await ensureModelSelected(ownerPage);

		mock.push([
			{ matchLast: "OWNER_INIT_B", text: "OWNER_B_READY" },
			{ matchLast: "VIEWER_INIT_A", text: "VIEWER_A_READY" },
			{ matchLast: "OWNER_INIT_C", text: "OWNER_C_READY" },
			{ matchLast: "SHARED_ORDINARY_MSG", text: "SHARED_ORDINARY_OK" },
		]);

		await sendViaUi(ownerPage, "OWNER_INIT_B");
		await expect
			.poll(async () => (await ownerPage.locator("body").innerText()).includes("OWNER_B_READY"), { timeout: 25_000 })
			.toBe(true);

		await pageWsSend(ownerPage, {
			type: "plan_update",
			steps: [
				{ id: "s1", content: "B-step-1", status: "pending" },
				{ id: "s2", content: "B-step-2", status: "done" },
				{ id: "s3", content: "B-step-3", status: "done" },
				{ id: "last", content: "B-step-last", status: "done" },
			],
			activeStepId: "s1",
		});
		await expect
			.poll(async () => (await ownerPage.locator(".plan-board-row").count()) === 4, { timeout: 10_000 })
			.toBe(true);

		const viewerCtx = await newRealContext(rb.browser);
		const viewerPage = await openAuthedPage(viewerCtx, server);
		await patchWsOnPage(viewerPage);
		await ensureModelSelected(viewerPage);

		await sendViaUi(viewerPage, "VIEWER_INIT_A");
		await expect
			.poll(async () => (await viewerPage.locator("body").innerText()).includes("VIEWER_A_READY"), { timeout: 25_000 })
			.toBe(true);

		await pageWsSend(viewerPage, {
			type: "plan_update",
			steps: [{ id: "last", content: "A-step-last-keep", status: "pending" }],
			activeStepId: "last",
		});
		await expect
			.poll(async () => (await viewerPage.locator(".plan-board-row").count()) === 1, { timeout: 10_000 })
			.toBe(true);

		// 乙从侧栏「另一处」打开甲的会话 B
		const elsewhere = viewerPage.locator(".session-item:visible, .lp-tree-session-item:visible").filter({
			hasText: /OWNER_INIT_B/,
		});
		await expect.poll(async () => await elsewhere.count(), { timeout: 15_000 }).toBeGreaterThan(0);
		await elsewhere.first().click();
		await expect
			.poll(async () => (await viewerPage.locator(".plan-board-row").count()) === 4, { timeout: 15_000 })
			.toBe(true);

		// 1) #1283: 乙在共享会话 B 输入 /reload，应重载并收到提示，不能触发模型调用
		const reqCountBefore = mock.requests.length;
		await sendSlashViaUi(viewerPage, "/reload");
		await expect
			.poll(
				async () => {
					const txt = await viewerPage.locator("body").innerText();
					return txt.includes("已重新加载扩展") || txt.includes("Reloaded extensions");
				},
				{ timeout: 10_000 },
			)
			.toBe(true);
		expect(mock.requests.length).toBe(reqCountBefore);

		// 2) #1283: 甲新建并切到会话 C，乙仍在共享 B 时再发 /reload，依然只重载 B、通知回乙、不进模型
		await ownerPage.locator("button.lp-new-chat-primary").first().click();
		await ownerPage.waitForTimeout(800);
		await ensureModelSelected(ownerPage);
		await sendViaUi(ownerPage, "OWNER_INIT_C");
		await expect
			.poll(async () => (await ownerPage.locator("body").innerText()).includes("OWNER_C_READY"), { timeout: 25_000 })
			.toBe(true);

		const reqAfterC = mock.requests.length;
		await sendSlashViaUi(viewerPage, "/reload");
		await expect
			.poll(
				async () => {
					const txt = await viewerPage.locator("body").innerText();
					return txt.includes("已重新加载扩展") || txt.includes("Reloaded extensions");
				},
				{ timeout: 10_000 },
			)
			.toBe(true);
		expect(mock.requests.length).toBe(reqAfterC);

		// 3) #1283: 共享会话拒绝宿主级命令 /cwd（发 warning 给乙，不进模型），普通消息正常进模型
		await sendSlashViaUi(viewerPage, "/cwd");
		await expect
			.poll(
				async () => {
					const txt = await viewerPage.locator("body").innerText();
					return txt.includes("共享视图暂不支持") || txt.includes("not supported from a shared view");
				},
				{ timeout: 10_000 },
			)
			.toBe(true);
		expect(mock.requests.length).toBe(reqAfterC);

		await sendViaUi(viewerPage, "SHARED_ORDINARY_MSG");
		await expect
			.poll(async () => (await viewerPage.locator("body").innerText()).includes("SHARED_ORDINARY_OK"), {
				timeout: 25_000,
			})
			.toBe(true);

		// 4) #1284: 乙在共享会话 B 切换第 1 项状态、编辑第 2 项内容、删除第 4 项（last）
		const statusBtns = viewerPage.locator(".plan-board-row button.plan-board-status");
		await statusBtns.nth(0).click();
		await expect
			.poll(async () => await statusBtns.nth(0).getAttribute("class"), { timeout: 10_000 })
			.toContain("status-in_progress");

		const editBtns = viewerPage.locator('.plan-board-row button[title*="编辑"], .plan-board-row button[title*="Edit"]');
		await editBtns.nth(1).click();
		const editInput = viewerPage.locator(".plan-board-edit-input");
		await editInput.fill("B-step-2-edited");
		await editInput.press("Enter");
		await expect
			.poll(async () => (await viewerPage.locator("body").innerText()).includes("B-step-2-edited"), { timeout: 10_000 })
			.toBe(true);

		const deleteBtns = viewerPage.locator(
			'.plan-board-row button[title*="删除"], .plan-board-row button[title*="Delete"]',
		);
		await expect.poll(async () => await deleteBtns.count(), { timeout: 5_000 }).toBe(4);
		await deleteBtns.nth(3).click();
		await expect
			.poll(async () => (await viewerPage.locator(".plan-board-row").count()) === 3, { timeout: 10_000 })
			.toBe(true);

		// 5) #1284 + #1283 只读共享验证：以 readOnly 打开 B 后，PlanBoard 无编辑/删除按钮，强发 /reload 或 plan_step_delete 都被只读拒绝
		await pageWsSend(viewerPage, { type: "get_state" });
		await viewerPage.waitForTimeout(300);
		const snapText = await viewerPage.evaluate(() => {
			const frames = ((window as any).__wsFrames ?? []) as Array<Record<string, any>>;
			const found = frames.find((f) => f.type === "snapshot" && f.state?.sharedConversation?.conversationId);
			return found ? JSON.stringify(found.state.sharedConversation) : "";
		});
		if (snapText) {
			const { owner: ownerId, conversationId: bConvId } = JSON.parse(snapText) as {
				owner: string;
				conversationId: string;
			};
			await pageWsSend(viewerPage, {
				type: "open_session_command",
				requestId: "ro-check",
				key: { engine: "pi", id: bConvId },
				hint: { owner: ownerId, conversationId: bConvId },
				readOnly: true,
			});
			await expect
				.poll(
					async () =>
						(await viewerPage
							.locator('.plan-board-row button[title*="删除"], .plan-board-row button[title*="Delete"]')
							.count()) === 0,
					{ timeout: 10_000 },
				)
				.toBe(true);
			const reqBeforeRo = mock.requests.length;
			await pageWsSend(viewerPage, { type: "prompt", text: "/reload" });
			await pageWsSend(viewerPage, { type: "plan_step_delete", stepId: "s3", conversationId: bConvId });
			await expect
				.poll(
					async () => {
						const txt = await viewerPage.locator("body").innerText();
						return txt.includes("只读") || txt.includes("read-only");
					},
					{ timeout: 10_000 },
				)
				.toBe(true);
			expect(mock.requests.length).toBe(reqBeforeRo);
			expect(await viewerPage.locator(".plan-board-row").count()).toBe(3);
		}

		// 6) #1284: 乙切回自己的会话 A，A 的同名步骤 "last" 必须完好无损
		const ownA = viewerPage.locator(".session-item:visible, .lp-tree-session-item:visible").filter({
			hasText: /VIEWER_INIT_A/,
		});
		await ownA.first().click();
		await expect
			.poll(async () => (await viewerPage.locator("body").innerText()).includes("A-step-last-keep"), {
				timeout: 10_000,
			})
			.toBe(true);
		expect(await viewerPage.locator(".plan-board-row").count()).toBe(1);

		// 7) 点击任务看板关闭按钮直接清空任务
		const clearBtn = viewerPage
			.locator('.plan-board button[title*="清空"], .plan-board button[title*="clear plan"]')
			.first();
		await clearBtn.waitFor({ state: "visible", timeout: 5_000 });
		await clearBtn.click();
		await expect
			.poll(async () => (await viewerPage.locator(".plan-board").count()) === 0, { timeout: 10_000 })
			.toBe(true);
	}, 120_000);

	it("Pi 停止生成并重新加载历史投影后，编辑最新提问重问成功不报找不到消息（#1285）", async () => {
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
		await patchWsOnPage(page);
		await ensureModelSelected(page);

		mock.push([
			{ matchLast: "EDIT_ABORT_TARGET", text: "SLOW_STREAM_ANSWER", delayMs: 4_000 },
			{ matchLast: "EDITED_REASK_PROMPT", text: "EDITED_REASK_SUCCESS_OK" },
		]);

		await sendViaUi(page, "EDIT_ABORT_TARGET");
		const stopBtn = page.locator("button.btn.stop:visible").first();
		await stopBtn.waitFor({ state: "visible", timeout: 15_000 });
		await stopBtn.click();
		await expect
			.poll(async () => (await page.locator("button.btn.stop:visible").count()) === 0, { timeout: 10_000 })
			.toBe(true);

		// 刷新页面，触发从历史/快照恢复后再编辑
		await page.reload({ waitUntil: "domcontentloaded" });
		await page.locator("textarea:visible").first().waitFor({ state: "visible" });
		await page.waitForTimeout(1500);

		const lastUserMsg = page.locator(".msg.msg-user").last();
		await lastUserMsg.hover();
		const editBtn = lastUserMsg
			.locator("button.msg-action")
			.filter({ hasText: /编辑|Edit/i })
			.first();
		await editBtn.waitFor({ state: "visible", timeout: 10_000 });
		await editBtn.click();

		const editorTa = page.locator(".msg-editor textarea:visible").first();
		await editorTa.waitFor({ state: "visible", timeout: 5_000 });
		await editorTa.fill("EDITED_REASK_PROMPT");
		await page.locator(".msg-editor-actions button.btn.primary").first().click();

		await expect
			.poll(async () => (await page.locator("body").innerText()).includes("EDITED_REASK_SUCCESS_OK"), {
				timeout: 25_000,
			})
			.toBe(true);
		expect(await page.locator("body").innerText()).not.toContain("找不到要编辑的消息");
	}, 90_000);

	it("长文本输入跳过补全避免 413、粘贴自动转 TXT 保留原提问、手动转 TXT 与阈值关闭（#1286）", async () => {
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
		await patchWsOnPage(page);
		await ensureModelSelected(page);

		let completeRequests = 0;
		page.on("request", (req) => {
			if (req.url().includes("/api/composer/complete")) completeRequests += 1;
		});

		// 1. 超过 8192 字符时前端直接跳过补全请求，不报错
		const ta = page.locator("textarea:visible").first();
		await ta.fill("a".repeat(8193));
		await page.waitForTimeout(800);
		expect(completeRequests).toBe(0);
		expect(await page.locator("body").innerText()).not.toContain("补全失败");

		// 2. 保留原提问并粘贴 4500 字符纯文本，自动转为 .txt 附件并保留原提问
		await ta.fill("帮我找出第一处异常");
		await page.evaluate(() => {
			const el = document.querySelector("textarea");
			if (!el) throw new Error("textarea not found");
			const dt = new DataTransfer();
			dt.setData("text/plain", "L".repeat(4500));
			const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
			el.dispatchEvent(ev);
		});

		await expect
			.poll(async () => (await page.locator("body").innerText()).includes("pasted-text-1.txt"), { timeout: 10_000 })
			.toBe(true);
		const val = await ta.inputValue();
		expect(val).toContain("帮我找出第一处异常");
		expect(val).toContain("@pasted-text-1.txt");
		expect(await page.locator("body").innerText()).not.toContain("未能存入草稿");

		// 2.1 粘贴图片与普通文件时，输入框均应出现对应的 @ 占位 token
		await page.evaluate(() => {
			const el = document.querySelector("textarea");
			if (!el) throw new Error("textarea not found");
			const dt = new DataTransfer();
			const pngBytes = Uint8Array.from(
				atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),
				(c) => c.charCodeAt(0),
			);
			dt.items.add(new File([pngBytes], "clip-shot.png", { type: "image/png" }));
			dt.items.add(new File(['{"ok":true}'], "clip-data.json", { type: "application/json" }));
			el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
		});
		await expect
			.poll(
				async () => {
					const v = await ta.inputValue();
					return v.includes("@clip-shot.png") && v.includes("@clip-data.json");
				},
				{ timeout: 10_000 },
			)
			.toBe(true);

		// 3. 手动点击「转为 TXT」按钮将长草稿转为附件
		await ta.fill("D".repeat(1200));
		const toTxtBtn = page.locator('button:visible:has-text("转为 TXT"), button:visible:has-text("To TXT")').first();
		await toTxtBtn.waitFor({ state: "visible", timeout: 5_000 });
		await toTxtBtn.click();
		await expect
			.poll(async () => (await page.locator("body").innerText()).includes("pasted-text-2.txt"), { timeout: 10_000 })
			.toBe(true);

		// 4. 将 pasteLongTextThreshold 设为 0（关闭自动转换）后，粘贴 4500 字符直接留在输入框
		await pageWsSend(page, { type: "set_settings", pasteLongTextThreshold: 0 });
		await page.waitForTimeout(500);
		await ta.fill("");
		await page.evaluate(() => {
			const el = document.querySelector("textarea");
			if (!el) throw new Error("textarea not found");
			const dt = new DataTransfer();
			dt.setData("text/plain", "M".repeat(4500));
			const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
			el.dispatchEvent(ev);
		});
		await page.waitForTimeout(400);
		expect(await page.locator("body").innerText()).not.toContain("pasted-text-3.txt");
	}, 90_000);
});
