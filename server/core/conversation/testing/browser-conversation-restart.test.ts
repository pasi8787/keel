import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "@playwright/test";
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

/**
 * 真机 B 档：**服务重启后重开上一次的对话**。
 *
 * 钉的是会话恢复这条链：真转录文件 → 重启进程 → 从侧栏/URL 重新打开同一条对话 → 消息还在、
 * 转录没被写坏、磁盘健康索引落在 dataDir/cache 下。
 *
 * 运行方式（先构建产物）：
 *   npm run build
 *   KEEL_E2E=1 npx vitest run server/core/conversation/testing/browser-conversation-restart.test.ts
 */
const ENABLED = realBrowserEnabled();

describe.runIf(ENABLED)(ENABLED ? "服务重启后重开对话（真机 B 档）" : realBrowserGateHint(), () => {
	let mock: MockOpenAiServer;
	let server: IsolatedKeelServer;
	let browser: Browser;
	let ctx: BrowserContext;
	let rootDir: string | undefined;

	beforeAll(async () => {
		mock = await startMockOpenAiLlm();
		server = await startIsolatedKeelServer({ mockBaseUrl: mock.baseUrl, keepFiles: true });
		browser = (await launchRealBrowser()).browser;
		ctx = await newRealContext(browser);
	}, 90_000);

	afterAll(async () => {
		await browser?.close().catch(() => {});
		if (server) await server.stop();
		if (mock) await mock.close();
		if (rootDir) {
			try {
				rmSync(rootDir, { recursive: true, force: true });
			} catch {
				// Windows 句柄释放稍滞后，临时目录交给系统清理。
			}
		}
	}, 60_000);

	async function ensureModelSelected(target: Page): Promise<void> {
		const chip = target
			.locator("button.chip:visible")
			.filter({ hasText: /Mock GPT|选择模型/ })
			.last();
		if (await chip.count()) {
			const txt = await chip.innerText();
			if (txt.includes("选择模型")) {
				await chip.click();
				await target.waitForTimeout(400);
				await target.locator("button.dd-item:visible").filter({ hasText: "Mock GPT" }).first().click();
				await target.waitForTimeout(1000);
			}
		}
	}

	function transcriptFiles(agentDir: string): string[] {
		const out: string[] = [];
		const walk = (dir: string): void => {
			let entries;
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				const path = join(dir, entry.name);
				if (entry.isDirectory()) walk(path);
				else if (entry.name.endsWith(".jsonl")) out.push(path);
			}
		};
		walk(agentDir);
		return out;
	}

	it("服务重启后重开上次的对话：消息还在、转录完好、健康索引已落盘", async () => {
		mock.clear();
		mock.push([{ matchLast: "RESTART_SEED", text: "重启前的回复 RESTART_OK_777" }]);
		const page = await openAuthedPage(ctx, server);
		await page.locator("button.lp-new-chat-primary").first().click();
		await page.waitForTimeout(1500);
		await ensureModelSelected(page);
		const ta = page.locator("textarea:visible").first();
		await ta.fill("RESTART_SEED 这条消息必须在重启后还在");
		await ta.press("Enter");
		await expect
			.poll(async () => (await page.locator("body").innerText()).includes("RESTART_OK_777"), { timeout: 30_000 })
			.toBe(true);
		await page.waitForTimeout(1000);
		const sessionHash = page.url().includes("#") ? "#" + page.url().split("#")[1] : "";
		const transcriptsBefore = transcriptFiles(server.agentDir);
		expect(transcriptsBefore.length).toBeGreaterThan(0);
		const transcript = transcriptsBefore.sort((a, b) => readFileSync(b).length - readFileSync(a).length)[0]!;
		const transcriptText = readFileSync(transcript, "utf8");
		expect(transcriptText).toContain("这条消息必须在重启后还在");
		await page.close();

		// 真重启：同一根目录、新进程、新端口
		rootDir = server.rootDir;
		await server.stop();
		server = await startIsolatedKeelServer({ mockBaseUrl: mock.baseUrl, reuseRootDir: rootDir });

		const reopened = await openAuthedPage(ctx, server, sessionHash);
		await expect
			.poll(async () => (await reopened.locator("body").innerText()).includes("这条消息必须在重启后还在"), {
				timeout: 30_000,
			})
			.toBe(true);
		expect(await reopened.locator("body").innerText()).toContain("重启前的回复 RESTART_OK_777");

		// 转录没被重启写坏：每行还是完整 JSON，原有消息一条不少
		const afterText = readFileSync(transcript, "utf8");
		for (const line of afterText.split("\n").filter((l) => l.trim())) JSON.parse(line);
		expect(afterText).toContain("这条消息必须在重启后还在");
		expect(afterText).toContain("重启前的回复 RESTART_OK_777");

		// 重启后打开会话时，健康签名落到磁盘索引（下次重开就不用重扫全文件）
		const indexPath = join(server.dataDir, "cache", "transcript-health.json");
		expect(existsSync(indexPath)).toBe(true);
		expect(readFileSync(indexPath, "utf8").toLowerCase()).toContain(transcript.toLowerCase().split("\\").pop()!);

		// 侧栏也应该还认这条会话
		await reopened.reload({ waitUntil: "domcontentloaded" });
		await reopened.locator("textarea:visible").first().waitFor({ state: "visible" });
		await expect
			.poll(async () => (await reopened.locator("body").innerText()).includes("这条消息必须在重启后还在"), {
				timeout: 30_000,
			})
			.toBe(true);
		await reopened.close();
	}, 120_000);
});
