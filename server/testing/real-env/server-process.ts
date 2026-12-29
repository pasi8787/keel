/**
 * B 档真机：**真进程**的 Keel 服务（`dist/server/index.js`），隔离到临时目录、动态端口、带口令。
 *
 * 几条踩过的坑，写在类型里而不是文档里（谁 import 谁看见）：
 * - 必须**先** `npm run build`：服务端读仓库 `dist/`、前端读 `web/dist/`，缺一个就报 `REAL_ENV_MISSING_BUILD`；
 * - 用例里**不许**自己 `execSync("npm run build")`：多 worker 并行下一个用例重写 `dist/` 时另一个正在
 *   `spawn dist/server/index.js`，会出与被测逻辑无关的假红（构建由你手动跑一次）；
 * - 端口是**动态**的（`listen(0)` 拿空闲口）而不是写死槽位：写死槽位时旧进程没清干净会「就绪」在旧构建上；
 * - 收尾必须真的杀掉进程树（Windows 走 `taskkill /T /F`），否则下一轮残留 server 占着端口跑出假绿。
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const SERVER_ENTRY = path.join(ROOT, "dist", "server", "index.js");
const WEB_ENTRY = path.join(ROOT, "web", "dist", "index.html");

/** 缺产物时的统一报错文案（指纹 `REAL_ENV_MISSING_BUILD`，用例可据此断言/跳过）。 */
export function missingBuildReason(): string | null {
	const missing = [SERVER_ENTRY, WEB_ENTRY].filter((p) => !fs.existsSync(p));
	if (missing.length === 0) return null;
	return `REAL_ENV_MISSING_BUILD：缺 ${missing.map((p) => path.relative(ROOT, p)).join("、")}；请先运行 \`npm run build\`（真机用例不自己构建，见 server/testing/real-env/server-process.ts）`;
}

export function assertBuiltArtifactsExist(): void {
	const reason = missingBuildReason();
	if (reason) throw new Error(reason);
}

/** 拿一个此刻空闲的本地端口（不写死槽位）。 */
export async function freeLocalPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.once("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			srv.close(() => resolve(port));
		});
	});
}

export interface IsolatedKeelServer {
	baseUrl: string;
	token: string;
	/** 本次隔离根目录；`reuseRootDir` 场景下不自动删，由调用方负责清理。 */
	rootDir: string;
	dataDir: string;
	agentDir: string;
	workDir: string;
	logFile: string;
	/** 本次起的服务进程 pid（排障用）。 */
	pid: number | undefined;
	stop(): Promise<void>;
}

export interface IsolatedKeelServerOptions {
	/** 被测模型用到的 OpenAI 兼容端点（通常是 `startMockOpenAiLlm()` 的 `baseUrl`）。 */
	mockBaseUrl: string;
	models?: Array<{ id: string; name: string }>;
	providerId?: string;
	/** 额外注入的服务端环境变量（如 `KEEL_*` 开关）。 */
	env?: Record<string, string>;
	/** 工作目录里的种子文件（默认写一份 README.md）。 */
	seedFiles?: Record<string, string>;
	/**
	 * 复用上一次的根目录（真机「重启后再打开」场景）：`data/agent/work` 原样保留，
	 * 端口与口令仍然每次新拿。此时**不**重写 `client-state.json` 与种子文件（否则会把
	 * 上次跑出来的会话/设置覆盖掉），临时目录也交给调用方清理（见返回的 `rootDir`）。
	 */
	reuseRootDir?: string;
	/**
	 * 停服务时**不删**根目录（「待会儿还要用同一份数据重启」的场景，配合下一次的 `reuseRootDir`）——
	 * 此时根目录交给调用方清理（见返回的 `rootDir`）。
	 */
	keepFiles?: boolean;
}

/**
 * 在 `os.tmpdir` 下拉起**完全隔离**的 Keel 服务：独立 data / 模型目录、动态端口、口令鉴权，
 * 模型标成 mock provider 指到 `mockBaseUrl`，默认模型写进 `client-state`（新对话直接可用）。
 */
export async function startIsolatedKeelServer(opts: IsolatedKeelServerOptions): Promise<IsolatedKeelServer> {
	assertBuiltArtifactsExist();
	const providerId = opts.providerId ?? "mock";
	const models = opts.models ?? [{ id: "mock-gpt", name: "Mock GPT" }];
	const reuse = Boolean(opts.reuseRootDir);
	const keepOnStop = reuse || opts.keepFiles === true;
	const rootDir = opts.reuseRootDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "keel-real-env-"));
	const dataDir = path.join(rootDir, "data");
	const agentDir = path.join(rootDir, "agent");
	const workDir = path.join(rootDir, "work");
	fs.mkdirSync(dataDir, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(workDir, { recursive: true });
	if (!reuse) {
		for (const [rel, content] of Object.entries(opts.seedFiles ?? { "README.md": "# Real-Env Workspace\n" })) {
			const target = path.join(workDir, rel);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, content);
		}
	}

	const token = "real-env-token";
	const port = await freeLocalPort();
	fs.writeFileSync(
		path.join(agentDir, "auth.json"),
		JSON.stringify({ [providerId]: { type: "api_key", key: "mock-key" } }),
	);
	fs.writeFileSync(
		path.join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[providerId]: {
					api: "openai-completions",
					baseUrl: opts.mockBaseUrl,
					apiKey: "mock-key",
					models: models.map((m) => ({ id: m.id, name: m.name, input: ["text"] })),
				},
			},
		}),
	);
	fs.writeFileSync(
		path.join(agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: providerId, defaultModel: models[0].id, defaultProviderId: providerId }),
	);
	// Keel 全局默认模型存在服务端 client-state（`__settings__`），新建草稿会话优先读这里。
	// 复用根目录时不重写：那会把上一次跑出来的会话列表/设置覆盖掉。
	const defaultModelRef = `${providerId}/${models[0].id}`;
	if (!reuse) {
		fs.writeFileSync(
			path.join(dataDir, "client-state.json"),
			JSON.stringify({ __settings__: { defaultModel: defaultModelRef, defaultModels: { pi: defaultModelRef } } }),
		);
	}

	const logFile = path.join(dataDir, "server.log");
	const logFd = fs.openSync(logFile, "a");
	const child: ChildProcess = spawn(process.execPath, [SERVER_ENTRY, "--cwd", workDir], {
		cwd: ROOT,
		env: {
			...process.env,
			KEEL_HOST: "127.0.0.1",
			KEEL_PORT: String(port),
			KEEL_DATA_DIR: dataDir,
			PI_CODING_AGENT_DIR: agentDir,
			KEEL_PLUGIN_CATALOG_URL: "off",
			KEEL_SDK: "bundled",
			KEEL_LOCALE: "zh",
			KEEL_TOKEN: token,
			...(opts.env ?? {}),
		},
		stdio: ["ignore", logFd, logFd],
		windowsHide: true,
	});

	const baseUrl = `http://127.0.0.1:${port}`;
	let stopped = false;
	const stop = async () => {
		if (stopped) return;
		stopped = true;
		if (child.pid && child.exitCode === null) {
			if (process.platform === "win32") {
				const { execFileSync } = await import("node:child_process");
				try {
					execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
				} catch {
					// already exited
				}
			} else {
				try {
					child.kill("SIGKILL");
				} catch {
					// already exited
				}
			}
		}
		fs.closeSync(logFd);
		// 复用/保留根目录时不删（下一次重启还要读它），由用例自己清。
		if (keepOnStop) return;
		// Windows 下文件句柄释放稍滞后，重试删除临时目录；失败不阻塞测试退出（系统临时目录自清理）。
		for (let i = 0; i < 5; i++) {
			try {
				fs.rmSync(rootDir, { recursive: true, force: true });
				break;
			} catch {
				await new Promise((r) => setTimeout(r, 300));
			}
		}
	};

	for (let i = 0; i < 120; i++) {
		try {
			const res = await fetch(`${baseUrl}/api/health`);
			if (res.ok) {
				return { baseUrl, token, rootDir, dataDir, agentDir, workDir, logFile, pid: child.pid, stop };
			}
		} catch {
			// not ready yet
		}
		if (child.exitCode !== null) {
			const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").slice(-2000) : "";
			await stop();
			throw new Error(`隔离 Keel 服务提前退出（code=${child.exitCode}）：\n${log}`);
		}
		await new Promise((r) => setTimeout(r, 250));
	}
	await stop();
	throw new Error("隔离 Keel 服务启动超时（30s）");
}
