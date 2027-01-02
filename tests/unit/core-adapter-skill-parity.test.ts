import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientStateStore } from "../../server/client-state.js";
import { createCoreSettingsHost, type CoreSettingsAdapterOptions } from "../../server/core-settings-adapter.js";
import * as skillDiscovery from "../../server/skill-discovery.js";
import type { ServerMessage } from "../../shared/protocol-server-messages.js";

// 包一层真实实现计数：其余用例照旧走真实磁盘扫描，缓存用例只读调用次数。
vi.mock("../../server/skill-discovery.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../server/skill-discovery.js")>();
	let calls = 0;
	let impl: typeof actual.discoverDiskSkills = actual.discoverDiskSkills;
	return {
		...actual,
		__skillScanCalls: () => calls,
		__realScan: actual.discoverDiskSkills,
		__setScanImpl: (fn: typeof actual.discoverDiskSkills) => {
			impl = fn;
		},
		discoverDiskSkills: (...args: Parameters<typeof actual.discoverDiskSkills>) => {
			calls += 1;
			return impl(...args);
		},
	};
});

const CLIENT_ID = "skill-parity-client";

/** SDK resourceLoader 只上报 `.pi/skills` 口径的技能（模拟 SDK 扫描范围）。 */
function fakeSession(sdkSkills: Array<{ name: string; description: string }>) {
	return {
		resourceLoader: {
			getSkills: () => ({ skills: sdkSkills }),
			getExtensions: () => ({ extensions: [] }),
		},
	};
}

function writeSkill(cwd: string, root: string, name: string, description: string, extraFrontmatter = ""): void {
	const dir = join(cwd, root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "SKILL.md"),
		`---\nname: ${name}\ndescription: ${description}\n${extraFrontmatter}---\n# ${name}\n`,
		"utf8",
	);
}

describe("提示词口径对齐：磁盘发现技能进入 <available_skills>", () => {
	let dir: string;
	let store: ClientStateStore;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "core-adapter-skill-parity-"));
		store = new ClientStateStore(join(dir, "client-state.json"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	function options(overrides: Partial<CoreSettingsAdapterOptions> = {}): CoreSettingsAdapterOptions {
		return {
			clientId: CLIENT_ID,
			stateStore: store,
			emit: (msg: ServerMessage) => void msg,
			isClosed: () => false,
			cwd: dir,
			agentDir: join(dir, "agent"),
			isDisposed: () => false,
			isStreaming: () => false,
			getSession: () => fakeSession([]),
			getApprovalPolicy: () => ({ allowAll: false, categories: [] }),
			lang: { get: () => "en", set: () => {} },
			...overrides,
		};
	}

	it("只存在于 .agents/skills 的技能进入提示词 skills（SDK 目录没有）", () => {
		writeSkill(dir, ".agents/skills", "agents-only", "Disk-only skill");
		const host = createCoreSettingsHost(
			options({ getSession: () => fakeSession([{ name: "demo", description: "SDK skill" }]) }),
		);
		const snap = host.promptSnapshot();
		expect(snap.texts.skills).toContain("agents-only");
		expect(snap.texts.skills).toContain("demo");
		expect(snap.full).toContain("<available_skills>");
		expect(snap.full).toContain("agents-only");
	});

	it("同名技能以 SDK 条目为准（磁盘条目不重复、不覆盖 SDK 描述）", () => {
		writeSkill(dir, ".agents/skills", "same-name", "disk description");
		const host = createCoreSettingsHost(
			options({ getSession: () => fakeSession([{ name: "same-name", description: "sdk description" }]) }),
		);
		const snap = host.promptSnapshot();
		expect(snap.texts.skills).toContain("sdk description");
		expect(snap.texts.skills).not.toContain("disk description");
	});

	it("设置里禁用的技能从并集里拿掉", () => {
		store.saveSettings(CLIENT_ID, { disabledSkills: ["demo", "agents-only"] });
		writeSkill(dir, ".agents/skills", "agents-only", "Disk-only skill");
		const host = createCoreSettingsHost(
			options({ getSession: () => fakeSession([{ name: "demo", description: "SDK skill" }]) }),
		);
		const snap = host.promptSnapshot();
		expect(snap.texts.skills).not.toContain("agents-only");
		expect(snap.texts.skills).not.toContain("demo");
	});

	it("disable-model-invocation 的磁盘技能不进提示词 skills（与 agent 侧技能目录口径一致）", () => {
		writeSkill(dir, ".agents/skills", "hidden-skill", "Hidden skill", "disable-model-invocation: true\n");
		const host = createCoreSettingsHost(options({ getSession: () => fakeSession([]) }));
		const snap = host.promptSnapshot();
		expect(snap.texts.skills).not.toContain("hidden-skill");
		expect(snap.full).not.toContain("hidden-skill");
	});

	it("TTL 内第二次 promptSnapshot 不再扫盘（discoverDiskSkills 只调一次）", () => {
		const before = (skillDiscovery as any).__skillScanCalls();
		const host = createCoreSettingsHost(options());
		host.promptSnapshot();
		const afterFirst = (skillDiscovery as any).__skillScanCalls();
		host.promptSnapshot();
		const afterSecond = (skillDiscovery as any).__skillScanCalls();
		expect(afterFirst - before).toBe(1);
		expect(afterSecond - afterFirst).toBe(0);
	});

	it("TTL 过期后再次 promptSnapshot 重新扫盘", () => {
		vi.useFakeTimers();
		try {
			const host = createCoreSettingsHost(options());
			host.promptSnapshot(); // warms cache
			const mid = (skillDiscovery as any).__skillScanCalls();
			vi.advanceTimersByTime(30_001); // > DISK_SKILL_SCAN_TTL_MS (30_000)
			host.promptSnapshot();
			expect((skillDiscovery as any).__skillScanCalls() - mid).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("磁盘扫描抛错时降级：不抛异常、SDK 技能保留、磁盘技能不进提示词", () => {
		writeSkill(dir, ".agents/skills", "agents-only", "Disk-only skill");
		(skillDiscovery as any).__setScanImpl(() => {
			throw new Error("boom");
		});
		try {
			const host = createCoreSettingsHost(
				options({ getSession: () => fakeSession([{ name: "demo", description: "SDK skill" }]) }),
			);
			const snap = host.promptSnapshot();
			expect(snap.texts.skills).toContain("demo");
			expect(snap.texts.skills).not.toContain("agents-only");
			expect(snap.full).toContain("<available_skills>");
		} finally {
			(skillDiscovery as any).__setScanImpl((skillDiscovery as any).__realScan);
		}
	});
	it.each(["ask", "minimal"])("隐藏技能目录的预设（%s）不扫盘技能", (preset) => {
		writeSkill(dir, ".agents/skills", "agents-only", "磁盘独有技能");
		store.saveSettings(CLIENT_ID, { defaultAgentPreset: preset });
		const before = (skillDiscovery as any).__skillScanCalls();
		const host = createCoreSettingsHost(options());
		const snap = host.promptSnapshot();
		// 门控生效：一次磁盘扫描都没有发生（TTL 缓存也救不了「不该扫」）。
		expect((skillDiscovery as any).__skillScanCalls() - before).toBe(0);
		expect(snap.texts.skills).not.toContain("agents-only");
	});

	it("disabled / allowedSkills 忽略大小写匹配（agent 侧 filterToolsByPreset 就是 toLowerCase）", () => {
		// 1. disabledSkills 忽略大小写：agent 侧 filterToolsByPreset 用 toLowerCase
		writeSkill(dir, ".agents/skills", "FastAPI", "FastAPI skill");
		store.saveSettings(CLIENT_ID, { disabledSkills: ["fastapi"] });
		const host = createCoreSettingsHost(options());
		expect(host.promptSnapshot().texts.skills).not.toContain("FastAPI");

		// 2. allowedSkills 忽略大小写：白名单是小写，技能是混合大小写。
		// 独立 cwd：与上面第 1 段同目录会命中 (cwd, agentDir) 的 TTL 缓存，拿不到刚写入的技能。
		const dir2 = mkdtempSync(join(tmpdir(), "skill-allowed-"));
		try {
			writeSkill(dir2, ".agents/skills", "WebCrawler", "Crawler skill");
			const host2 = createCoreSettingsHost(options({ cwd: dir2 }));
			const snap = host2.promptSnapshot(undefined, { allowedSkills: ["webcrawler"] });
			expect(snap.texts.skills).toContain("WebCrawler");
		} finally {
			rmSync(dir2, { recursive: true, force: true });
		}
	});
	it("diskSkillScanCache 超 64 键时逐出最旧键（不无限增长）", () => {
		const cwds: string[] = [];
		for (let i = 0; i < 65; i++) {
			const c = mkdtempSync(join(tmpdir(), "skill-cap-"));
			cwds.push(c);
			writeSkill(c, ".agents/skills", `s${i}`, `d${i}`);
			createCoreSettingsHost(options({ cwd: c })).promptSnapshot();
		}
		// 第 1 个键已被逐出：再查它必须重新扫盘（+1 次调用）。
		const before = (skillDiscovery as any).__skillScanCalls();
		createCoreSettingsHost(options({ cwd: cwds[0] })).promptSnapshot();
		expect((skillDiscovery as any).__skillScanCalls() - before).toBe(1);
		for (const c of cwds) rmSync(c, { recursive: true, force: true });
	});

	it("缓存键与 cwd 走 realpath 规范化：符号链接与真实路径共享同一缓存条目（P2-3）", () => {
		const realDir = mkdtempSync(join(tmpdir(), "skill-real-"));
		const linkParent = mkdtempSync(join(tmpdir(), "skill-link-"));
		const linkPath = join(linkParent, "ws");
		try {
			writeSkill(realDir, ".agents/skills", "Foo", "Foo skill");
			symlinkSync(realDir, linkPath, "dir");
			const before = (skillDiscovery as any).__skillScanCalls();
			// 先经符号链接路径、再经真实路径：realpath 键相同，只扫一次盘。
			expect(createCoreSettingsHost(options({ cwd: linkPath })).promptSnapshot().texts.skills).toContain("Foo");
			expect(createCoreSettingsHost(options({ cwd: realDir })).promptSnapshot().texts.skills).toContain("Foo");
			expect((skillDiscovery as any).__skillScanCalls() - before).toBe(1);
		} finally {
			rmSync(realDir, { recursive: true, force: true });
			rmSync(linkParent, { recursive: true, force: true });
		}
	});

	it("远程工作区 URI 的 cwd 不扫本地盘（短路，不污染缓存键）", () => {
		writeSkill(dir, ".agents/skills", "LocalSkill", "Local skill");
		const before = (skillDiscovery as any).__skillScanCalls();
		const host = createCoreSettingsHost(options());
		const snap = host.promptSnapshot(undefined, { cwd: "ssh://user@example.com:2222/proj" });
		expect((skillDiscovery as any).__skillScanCalls() - before).toBe(0);
		expect(snap.texts.skills).not.toContain("LocalSkill");
	});
});
