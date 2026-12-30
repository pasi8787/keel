import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openTurnSession } from "../../runtime/adapters/sdk/session-opener.js";
import { SessionRegistry } from "../../runtime/app/session-registry.js";
import { Conversation } from "../../runtime/kernel/conversation/conversation.js";
import { ConversationRegistry } from "../../runtime/kernel/conversation/index.js";
import { TurnRunner } from "../../runtime/domains/turns/turn-runner.js";
import { TurnSubmission } from "../../runtime/app/turn-submission.js";
import { subscribeSessionCompactionAndRetry } from "../../runtime/app/session-compaction.js";

const E2E = process.env.KEEL_E2E === "1";

/** 优先用 .scratch/pisa/package，否则在系统临时目录解包官方 pi-subagents@0.91.0（不污染仓库）。 */
async function ensurePiSubagentsDir(cleanups: Array<() => Promise<void> | void>): Promise<string> {
	const local = path.resolve(".scratch/pisa/package");
	if (fs.existsSync(path.join(local, "bundle", "index.js"))) return local;
	const { execFileSync } = await import("node:child_process");
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pisa-pkg-"));
	cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
	execFileSync("npm", ["pack", "pi-subagents@0.91.0", "--silent"], {
		cwd: tmp,
		stdio: "pipe",
		shell: process.platform === "win32",
	});
	const tgz = fs.readdirSync(tmp).find((f) => f.endsWith(".tgz"))!;
	execFileSync("tar", ["-xzf", tgz, "-C", tmp], { stdio: "pipe" });
	return path.join(tmp, "package");
}

describe.runIf(E2E)(
	E2E ? "深度真机验证：#1280 真实 pi-subagents 定时绑定 & #1281 真实 Pi 压缩事件" : "深度真机验证（KEEL_E2E=1 开启）",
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

		it("#1280：真实 pi-subagents 包经 openTurnSession 加载扩展时，子代理会话不创建项目定时 timer，主会话创建", async () => {
			const PISA_DIR = await ensurePiSubagentsDir(cleanups);
			const bundle = path.join(PISA_DIR, "bundle", "index.js");
			expect(fs.existsSync(bundle)).toBe(true);

			const root = fs.mkdtempSync(path.join(os.tmpdir(), "sched-1280-live-"));
			cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
			const agentDir = path.join(root, "agent");
			const extDir = path.join(agentDir, "extensions", "pi-subagents");
			fs.mkdirSync(path.dirname(extDir), { recursive: true });
			// 通过目录自动发现加载：extensions/<name>/package.json（pi-subagents 自带 pi.extensions）会被 discoverExtensionsInDir 找到
			fs.cpSync(PISA_DIR, extDir, { recursive: true });

			const cfgDir = path.join(agentDir, "extensions", "subagent");
			fs.mkdirSync(cfgDir, { recursive: true });
			fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ enableSlashCommands: false }));
			fs.writeFileSync(
				path.join(agentDir, "settings.json"),
				JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-gpt" }),
			);

			const cwd = path.join(root, "project");
			fs.mkdirSync(cwd, { recursive: true });

			// 预置一个项目级 interval 任务（every 1h，nextRunAt 在 1 小时后，launch 不会触发，纯测定时器 arm）
			const nowIso = new Date().toISOString();
			const nextIso = new Date(Date.now() + 3600_000).toISOString();
			const schedDir = path.join(cwd, ".pi", "subagents", "schedules", "sched-1h");
			fs.mkdirSync(schedDir, { recursive: true });
			fs.writeFileSync(
				path.join(schedDir, "schedule.json"),
				JSON.stringify({
					schemaVersion: 1,
					id: "sched-1h",
					name: "hourly",
					cwd,
					createdAt: nowIso,
					updatedAt: nowIso,
					paused: false,
					trigger: { kind: "interval", every: "1h", everyMs: 3600_000, anchorAt: nowIso, nextRunAt: nextIso },
					target: { workflowScript: 'return "OK";', args: {} },
					overlap: "skip",
					catchUp: "latest",
				}),
			);

			// 给 globalThis.setTimeout 包一层计数：记录延迟 >= 30 分钟的长定时器（pi-subagents arm 的唯一来源）
			const longTimers: Array<{ delay: number; stack: string }> = [];
			const origSetTimeout = globalThis.setTimeout;
			const wrappedSetTimeout = function (cb: any, delay?: number, ...rest: any[]) {
				if ((delay ?? 0) >= 30 * 60_000) {
					const stack = new Error().stack || "";
					if (stack.includes("pi-subagents")) longTimers.push({ delay: delay ?? 0, stack });
				}
				return (origSetTimeout as any)(cb, delay, ...rest);
			};
			globalThis.setTimeout = wrappedSetTimeout as unknown as typeof setTimeout;
			cleanups.push(() => {
				globalThis.setTimeout = origSetTimeout;
			});

			const prevEnv = process.env.PI_CODING_AGENT_DIR;
			process.env.PI_CODING_AGENT_DIR = agentDir;
			cleanups.push(() => {
				if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = prevEnv;
			});

			// 1. 持久化子代理会话开启 disableScheduleRuntime: true（SessionRegistry 对 conv.isRun 自动传入）
			const uiCtx = {
				hasUI: true,
				mode: "rpc",
				notify: () => {},
				setWidget: () => {},
				select: async () => undefined,
				confirm: async () => false,
				input: async () => undefined,
			};
			const liveReg = new SessionRegistry({ agentDir, clientId: "live-reg", uiContextOf: () => uiCtx });
			cleanups.push(() => liveReg.closeAll());

			const beforeUserReg = longTimers.length;
			await liveReg.ensure(
				new Conversation({ id: "user-1280", clientId: "live-reg", cwd, kind: "user", createdAt: Date.now() }),
			);
			const userRegTimers = longTimers.length - beforeUserReg;

			const beforeChildReg = longTimers.length;
			await liveReg.ensure(
				new Conversation({
					id: "child-1280",
					clientId: "live-reg",
					cwd,
					kind: "child",
					parentId: "user-1280",
					createdAt: Date.now(),
				}),
			);
			await liveReg.ensure(
				new Conversation({
					id: "subagent-1280",
					clientId: "live-reg",
					cwd,
					kind: "subagent",
					parentId: "user-1280",
					createdAt: Date.now(),
				}),
			);
			const childRegTimers = longTimers.length - beforeChildReg;

			expect(userRegTimers).toBeGreaterThanOrEqual(1);
			expect(childRegTimers).toBe(0);
		}, 90_000);

		it("#1281：真实 Pi AgentSession 压缩进行中投递通知与 queue=true，压缩回投不触发 abort、queue 保持 followUp", async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "compact-1281-real-"));
			cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
			const cwd = path.join(root, "work");
			fs.mkdirSync(cwd, { recursive: true });
			const agentDir = path.join(root, "agent");
			fs.mkdirSync(agentDir, { recursive: true });

			const http = await import("node:http");
			let summaryDelayMs = 0;
			const llm = http.createServer(async (req, res) => {
				let raw = "";
				for await (const c of req) raw += c;
				if (!req.url?.endsWith("/chat/completions")) {
					res.writeHead(404);
					res.end();
					return;
				}
				const body = JSON.parse(raw);
				const blob = JSON.stringify(body.messages || []);
				const isSummary = (body.tools?.length ?? 0) === 0 || blob.includes("Summarize") || blob.includes("summary");
				res.writeHead(200, { "content-type": "text/event-stream" });
				const send = (delta: Record<string, unknown>, finish: string | null) =>
					res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}

`);
				if (isSummary) {
					const delay = summaryDelayMs;
					setTimeout(() => {
						try {
							send({ role: "assistant", content: "COMPACTION_SUMMARY_OK" }, null);
							send({}, "stop");
							res.end("data: [DONE]\n\n");
						} catch {}
					}, delay);
					return;
				}
				send({ role: "assistant", content: "MAIN_ASSISTANT_REPLY" }, null);
				send({}, "stop");
				res.end("data: [DONE]\n\n");
			});
			await new Promise<void>((r) => llm.listen(0, "127.0.0.1", () => r()));
			const port = (llm.address() as any).port;
			cleanups.push(
				() =>
					new Promise<void>((r) => {
						(llm as any).closeAllConnections?.();
						llm.close(() => r());
					}),
			);

			fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({ mock: { type: "api_key", key: "k" } }));
			fs.writeFileSync(
				path.join(agentDir, "models.json"),
				JSON.stringify({
					providers: {
						mock: {
							api: "openai-completions",
							baseUrl: `http://127.0.0.1:${port}/v1`,
							apiKey: "k",
							models: [{ id: "m", name: "m", input: ["text"], contextWindow: 16384, maxTokens: 1024 }],
						},
					},
				}),
			);
			fs.writeFileSync(
				path.join(agentDir, "settings.json"),
				JSON.stringify({
					defaultProvider: "mock",
					defaultModel: "m",
					compaction: { enabled: true, reserveTokens: 16000, keepRecentTokens: 50 },
				}),
			);

			const sdk = await import("@earendil-works/pi-coding-agent");
			const created = await sdk.createAgentSession({ cwd, agentDir });
			const piSession = created.session as any;
			await piSession.bindExtensions({ mode: "rpc" });
			cleanups.push(() => piSession.dispose());

			const promptCalls: Array<{ text: string; streamingBehavior?: string }> = [];
			const origPrompt = piSession.prompt.bind(piSession);
			piSession.prompt = async (text: string, opts: any) => {
				promptCalls.push({ text: String(text).slice(0, 60), streamingBehavior: opts?.streamingBehavior });
				return origPrompt(text, opts);
			};
			let abortCalls = 0;
			const origAbort = piSession.abort.bind(piSession);
			piSession.abort = async () => {
				abortCalls++;
				return origAbort();
			};

			// 让历史足够长使 prepareCompaction 返回有效切点
			for (let i = 0; i < 6; i++)
				piSession.sessionManager.appendMessage({
					role: "user",
					content: [{ type: "text", text: "历史消息 ".repeat(30) + i }],
					timestamp: Date.now(),
				});

			const conv = new Conversation({
				id: "real-c1",
				clientId: "rt-1",
				title: "t",
				kind: "user",
				cwd,
				createdAt: Date.now(),
			});
			const registry = new ConversationRegistry<Conversation>();
			registry.add(conv);
			registry.activate(conv.id);
			const turns = new TurnRunner({
				clock: { now: () => Date.now(), after: async (ms: number) => new Promise((r) => setTimeout(r, ms)) } as any,
			});
			const sent: any[] = [];
			let drain: Promise<boolean> | undefined;
			const sub = new TurnSubmission({
				registry,
				sessions: { ensure: async () => ({ session: piSession }) } as any,
				turns,
				transport: { send: (m: any) => sent.push(m), isClosed: () => false } as any,
				turnInFlight: new Set(),
				isDisposed: () => false,
				publisher: { request() {} },
				pushConversations() {},
				createConversation: () => conv,
				flushConversation() {},
			} as any);

			subscribeSessionCompactionAndRetry({
				session: piSession,
				conv,
				sessionFile: piSession.sessionFile,
				trackToolEvent: (e: unknown) => turns.trackToolEvent(conv.id, e),
				requestPublish() {},
				requestOwnerPublish() {},
				drainParkedPrompts: () => {
					drain = sub.drainParked(conv.id);
				},
			});

			// 模拟父轮正在运行
			conv.beginTurn(Date.now());
			// 延迟摘要响应 1.5 秒，制造确定的压缩窗口
			summaryDelayMs = 1500;
			const compactP = piSession._runAutoCompaction("threshold", false);
			// 等 compaction_start 真正触发（conv.compaction 被 session-compaction 监听器置为非空）
			const t0 = Date.now();
			while (!conv.compaction && Date.now() - t0 < 4000) await new Promise((r) => setTimeout(r, 15));
			expect(conv.compaction).toBeTruthy();

			await sub.park(conv.id, "SUBAGENT_COMPLETION_NOTICE", "notice");
			await sub.submit("USER_QUEUED_MESSAGE", true, conv);
			await compactP;
			if (drain) await drain;
			await new Promise((r) => setTimeout(r, 300));

			piSession.prompt = origPrompt;
			await origAbort().catch(() => {});
			// 核心断言：压缩暂存回投全程没有调用 Pi SDK 的 abort()，且排队消息以 followUp 投递、通知以 steer 投递
			expect(abortCalls).toBe(0);
			const noticeCall = promptCalls.find((c) => c.text.includes("SUBAGENT_COMPLETION_NOTICE"));
			const queueCall = promptCalls.find((c) => c.text.includes("USER_QUEUED_MESSAGE"));
			expect(noticeCall, "notice was delivered: " + JSON.stringify(promptCalls)).toBeTruthy();
			expect(queueCall, "queue was delivered: " + JSON.stringify(promptCalls)).toBeTruthy();
			expect(queueCall?.streamingBehavior).toBe("followUp");
			expect(noticeCall?.streamingBehavior).not.toBe("followUp");
		}, 60_000);
	},
);
