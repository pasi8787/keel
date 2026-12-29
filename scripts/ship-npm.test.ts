import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { expandNpmFileList } from "./lib/npm-filelist.mjs";
import { packNpmFast } from "./lib/npm-fast-pack.mjs";
import { inspectNpmTarball } from "./lib/npm-tarball.mjs";
import { bumpPackageJson, bumpPackageLock, foldUnreleased, nextVersion } from "./lib/release-version.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("版本号推进", () => {
	it("patch / minor / major / 显式版本号", () => {
		expect(nextVersion("0.139.6", "patch")).toBe("0.139.7");
		expect(nextVersion("0.139.6", "minor")).toBe("0.140.0");
		expect(nextVersion("0.139.6", "major")).toBe("1.0.0");
		expect(nextVersion("0.139.6", "0.140.2")).toBe("0.140.2");
		expect(nextVersion("0.139.6", "v0.141.0")).toBe("0.141.0");
		expect(nextVersion("0.139.6")).toBe("0.139.7");
	});

	it("只许往前走：不更大或不是 x.y.z 就报错", () => {
		expect(() => nextVersion("0.139.6", "0.139.6")).toThrow(/必须大于当前版本/);
		expect(() => nextVersion("0.139.6", "0.139.5")).toThrow(/必须大于当前版本/);
		expect(() => nextVersion("0.139.6", "next")).toThrow(/不是 x\.y\.z/);
		expect(() => nextVersion("0.139.6", "")).toThrow();
	});
});

describe("版本行改写", () => {
	it("package.json 只改版本那一行", () => {
		const before = readFileSync(join(repoRoot, "package.json"), "utf8");
		const after = bumpPackageJson(before, "9.9.9");
		expect(JSON.parse(after).version).toBe("9.9.9");
		const changed = after.split("\n").filter((line, index) => line !== before.split("\n")[index]);
		expect(changed).toHaveLength(1);
	});

	it('package-lock.json 改根与 packages[""] 两处，嵌套依赖的版本一个都不动', () => {
		const before = readFileSync(join(repoRoot, "package-lock.json"), "utf8");
		const after = bumpPackageLock(before, "9.9.9");
		const parsedBefore = JSON.parse(before);
		const parsedAfter = JSON.parse(after);
		expect(parsedAfter.version).toBe("9.9.9");
		expect(parsedAfter.packages[""].version).toBe("9.9.9");
		expect(Object.keys(parsedAfter.packages).length).toBe(Object.keys(parsedBefore.packages).length);
		const mismatched: string[] = [];
		for (const [key, value] of Object.entries(parsedBefore.packages as Record<string, { version?: string }>)) {
			if (key === "") continue;
			if (parsedAfter.packages[key]?.version !== value.version) mismatched.push(key);
		}
		expect(mismatched).toEqual([]);
		const beforeLines = before.split("\n");
		const changed = after.split("\n").filter((line, index) => line !== beforeLines[index]);
		expect(changed).toHaveLength(2);
	});
});

describe("CHANGELOG 折叠", () => {
	const fixture = [
		"# Changelog",
		"",
		"## [Unreleased]",
		"",
		"### Fixed",
		"",
		"- 修了一件事。",
		"",
		"## [0.139.6] - 2026-12-29",
		"",
		"### Added",
		"",
		"- 旧版本的内容。",
		"",
		"[0.139.6]: https://github.com/xing-shuyin/keel/compare/v0.139.5...v0.139.6",
		"",
	].join("\n");

	it("把 Unreleased 折成新版本，compare 链接指向紧邻的上一版，并留一个空的 Unreleased", () => {
		const out = foldUnreleased(fixture, { version: "0.139.7", date: "2026-12-30", repoSlug: "xing-shuyin/keel" });
		expect(out).toContain("## [Unreleased]\n\n## [0.139.7] - 2026-12-30");
		expect(out).toContain("- 修了一件事。");
		expect(out).toContain("[0.139.7]: https://github.com/xing-shuyin/keel/compare/v0.139.6...v0.139.7");
		expect(out).not.toContain("compare/v0.139.5...v0.139.7");
		// 旧版本小节原样保留
		expect(out).toContain("## [0.139.6] - 2026-12-29");
		expect(out).toContain("- 旧版本的内容。");
		// Unreleased 折完之后是空的
		const lines = out.split("\n");
		const unreleased = lines.findIndex((line) => line.startsWith("## [Unreleased]"));
		expect(lines[unreleased + 1]).toBe("");
		expect(lines[unreleased + 2].startsWith("## [0.139.7]")).toBe(true);
	});

	it("Unreleased 空着就不让发版（逼着写变更说明）", () => {
		const empty = "# Changelog\n\n## [Unreleased]\n\n## [0.139.6] - 2026-12-29\n\n- 旧的。\n";
		expect(() => foldUnreleased(empty, { version: "0.139.7", date: "2026-12-30", repoSlug: "x/y" })).toThrow(
			/先把这次改了什么写进去/,
		);
	});

	it("没有 ## [Unreleased] 小节就报错", () => {
		expect(() => foldUnreleased("# Changelog\n", { version: "1.0.1", date: "2026-01-01", repoSlug: "x/y" })).toThrow(
			/找不到 ## \[Unreleased\]/,
		);
	});
});

describe("npm 打包文件清单（自算，替代 npm pack 的 16 秒扫描）", () => {
	let root: string;
	afterEach(() => {
		if (root) rmSync(root, { recursive: true, force: true });
	});

	function fixture(files: Record<string, string>, pkg: Record<string, unknown>) {
		root = mkdtempSync(join(tmpdir(), "npm-filelist-"));
		for (const [rel, content] of Object.entries(files)) {
			const abs = join(root, rel);
			mkdirSync(dirname(abs), { recursive: true });
			writeFileSync(abs, content);
		}
		return { root, pkg: { name: "demo", version: "1.0.0", files: ["dist/", "bin/keel.mjs"], ...pkg } };
	}

	it("按 files 展开目录，强制带上 README*/LICENSE*/CHANGELOG*，跳过 .DS_Store 与 *.log", () => {
		const { root: dir, pkg } = fixture(
			{
				"dist/server/index.js": "x",
				"dist/README.md": "x",
				"bin/keel.mjs": "#!/usr/bin/env node\n",
				"README.md": "x",
				"README.zh-CN.md": "x",
				LICENSE: "x",
				"CHANGELOG.md": "x",
				"package.json": "{}",
				"docs/archive/note.md": "x",
				"docs/README.md": "x", // 祖先目录里的 README 也算（npm 同样带上）
				"mobile/README.md": "x", // 没被 files 碰过的树：不收
				"dist/.DS_Store": "x",
				"dist/debug.log": "x",
				"node_modules/x/index.js": "x",
			},
			{ files: ["dist/", "bin/keel.mjs", "docs/archive/note.md"] },
		);
		const list = expandNpmFileList({ root: dir, pkg });
		expect(list).toContain("dist/server/index.js");
		expect(list).toContain("bin/keel.mjs");
		expect(list).toContain("README.md");
		expect(list).toContain("README.zh-CN.md");
		expect(list).toContain("LICENSE");
		expect(list).toContain("CHANGELOG.md");
		expect(list).toContain("dist/README.md");
		expect(list).toContain("docs/README.md");
		expect(list).toContain("package.json");
		expect(list).not.toContain("mobile/README.md");
		expect(list.some((path) => path.endsWith(".log") || path.includes(".DS_Store"))).toBe(false);
		expect(list.some((path) => path.startsWith("node_modules/"))).toBe(false);
		expect(list).toEqual([...list].sort());
	});

	it("真实仓库：files 字段里存在的条目都在清单里，且带上了常驻文件", () => {
		const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
		const list = expandNpmFileList({ root: repoRoot, pkg });
		const set = new Set(list);
		// package.json 与 bin 入口是仓库里常驻的；dist/ 这类构建产物只在跑过 build 之后才有，按需断言
		for (const required of ["package.json", "bin/keel.mjs"]) {
			expect(set.has(required), `清单里缺 ${required}`).toBe(true);
		}
		// 本地产物在就跟着断言，CI 的干净 checkout 里跳过（别把「没构建」判成打包漏件）
		for (const built of ["dist/server/index.js", "web/dist/index.html"]) {
			if (!existsSync(join(repoRoot, built))) continue;
			expect(set.has(built), `清单里缺 ${built}`).toBe(true);
		}
		// 每个落到磁盘上的 files 条目都必须被清单覆盖
		const missingFromList: string[] = [];
		for (const raw of pkg.files ?? []) {
			const clean = String(raw).split("./").join("").replace(/\/+$/, "");
			if (!clean || clean.includes("*") || clean.includes("{")) continue;
			if (existsSync(join(repoRoot, clean)) && !list.some((path) => path === clean || path.startsWith(`${clean}/`))) {
				missingFromList.push(clean);
			}
		}
		expect(missingFromList, "files 字段里这些条目没进清单").toEqual([]);
		expect(list.length).toBeGreaterThan(50);
	});
});

describe("fast-pack：自己打 tarball", () => {
	let root: string;
	afterEach(() => {
		if (root) rmSync(root, { recursive: true, force: true });
	});

	it("可执行脚本写 0755、普通文件 0644，包通过 inspectNpmTarball 校验", async () => {
		root = mkdtempSync(join(tmpdir(), "npm-fast-pack-"));
		mkdirSync(join(root, "bin"), { recursive: true });
		mkdirSync(join(root, "dist/server"), { recursive: true });
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				name: "demo-pkg",
				version: "1.0.0",
				bin: { demo: "bin/keel.mjs" },
				files: ["bin/keel.mjs", "dist/"],
			}),
		);
		writeFileSync(join(root, "bin/keel.mjs"), "#!/usr/bin/env node\nconsole.log('hi');\n");
		writeFileSync(join(root, "dist/server/index.js"), "export const x = 1;\n");

		const packed = await packNpmFast({ root, destination: join(root, "out") });
		expect(packed.filename).toBe("demo-pkg-1.0.0.tgz");
		expect(packed.inspection.problems).toEqual([]);
		expect(packed.inspection.bins).toEqual([{ command: "demo", path: "bin/keel.mjs", mode: 0o755 }]);
		// 再确认一遍权限位确实写进了 tarball
		expect(inspectNpmTarball(readFileSync(packed.file)).problems).toEqual([]);
	});
});
