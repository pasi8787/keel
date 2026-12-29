/**
 * 文档漂移守卫（原则：docs/README.md「约定」与 AGENTS.md §5）。
 *
 * 钉四件事，任何一条破了都是「文档和项目实际对不上」，红了就改文档、别改测试：
 * 1. 活文档里的相对链接必须真实存在（死链直接删，不要留悬空指针）。
 * 2. 活文档里反引号包住的仓库路径必须真实存在（单源文件搬了/删了要同步文档）。
 * 3. `AGENTS.md` 是热层：体积设上限，并且必须保留「以代码为准 + 当场改文档」那句提醒。
 * 4. 环境变量记账：代码里以 `env.X` 读到的 `KEEL_*` / `PI_*` 必须在 `docs/env-vars.md` 出现过；
 *    §「已知缺口」里的欠账数量是**棘轮**——只许变少（补一条就挪进主表），不许变多。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname);

/** 活文档：内容必须和实现对得上。归档区（docs/archive/）冻结只读，不在此列。 */
const LIVE_DOCS = [
	"AGENTS.md",
	"README.md",
	"README.zh-CN.md",
	"README.zh-TW.md",
	"docs/README.md",
	"docs/design-philosophy.md",
	"docs/project-outline.md",
	"docs/common-components.md",
	"docs/env-vars.md",
];

const AGENTS_MAX_LINES = 130;
const AGENTS_MAX_BYTES = 16 * 1024;

/** §「已知缺口」里还没写进主表的变量条数上限：只许降不许升。 */
const ENV_BACKLOG_MAX = 64;

const CODE_ROOTS = [
	"server",
	"web",
	"shared",
	"bin",
	"desktop",
	"browser",
	"mobile",
	"plugins",
	"scripts",
	"keel-engine",
	"docs",
	"tests-archive",
];
const PATH_IN_CODE_RE = /^[A-Za-z0-9_@./-]+\.(?:ts|tsx|mts|cts|js|mjs|cjs|json|md|css|html|yml|yaml)$/;

/**
 * 构建产物与下载件不算「仓库路径」：干净的 checkout（CI 的 unit job）里它们本来就不存在，
 * 文档里提到它们是正常的（比如「服务读 dist/server/index.js」），别为此报红。
 */
const BUILD_OUTPUT_PREFIXES = [
	"dist/",
	"web/dist/",
	"release/",
	"release-portable/",
	"bin/ffmpeg/",
	"bin/desktop-codec/",
	"bin/device-p2p/",
];

function isBuildOutput(value: string): boolean {
	return BUILD_OUTPUT_PREFIXES.some((prefix) => value.startsWith(prefix));
}

function readDoc(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

/** 活文档里的行内反引号片段。 */
function codeSpans(text: string): string[] {
	return [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);
}

describe("文档漂移守卫", () => {
	it("活文档不留死链", () => {
		const broken: string[] = [];
		for (const doc of LIVE_DOCS) {
			const text = readDoc(doc);
			for (const m of text.matchAll(/\[[^\]\n]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
				const raw = m[1]!;
				if (/^(https?:|mailto:|#)/.test(raw)) continue;
				const target = raw.split("#")[0]!;
				if (!target) continue;
				if (!existsSync(resolve(ROOT, dirname(doc), target))) broken.push(`${doc} → ${raw}`);
			}
		}
		expect(
			broken,
			`这些链接指向不存在的文件——要么改对，要么删掉（指向已删归档文档的一律删掉）：\n${broken.join("\n")}`,
		).toEqual([]);
	});

	it("活文档里写到的仓库路径必须真实存在", () => {
		const missing: string[] = [];
		for (const doc of LIVE_DOCS) {
			for (const span of codeSpans(readDoc(doc))) {
				const value = span.trim();
				if (!CODE_ROOTS.some((root) => value.startsWith(`${root}/`))) continue;
				if (!PATH_IN_CODE_RE.test(value)) continue;
				if (isBuildOutput(value)) continue;
				if (!existsSync(resolve(ROOT, value))) missing.push(`${doc} → ${value}`);
			}
		}
		expect(
			missing,
			`文档里写的路径不存在了（文件被搬走/删掉了？同步文档，别让读者照空路径找）：\n${missing.join("\n")}`,
		).toEqual([]);
	});

	it("AGENTS.md 保持热层体积，并写着「以代码为准、当场改文档」", () => {
		const text = readDoc("AGENTS.md");
		expect(text.split("\n").length).toBeLessThanOrEqual(AGENTS_MAX_LINES);
		expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(AGENTS_MAX_BYTES);
		expect(
			text,
			"AGENTS.md 必须保留文档漂移的处置口径：文档和实现对不上时以代码为准，并在同一个提交里改文档",
		).toContain("以代码为准");
		expect(text).toContain("docs-drift.test.ts");
	});

	it("代码里读到的环境变量都在 docs/env-vars.md 记账，欠账只许变少", () => {
		const doc = readDoc("docs/env-vars.md");
		const documented = new Set([...doc.matchAll(/`((?:KEEL|PI)_[A-Z0-9_]+)`/g)].map((m) => m[1]!));

		const found = new Set<string>();
		const walk = (dir: string): void => {
			let entries;
			try {
				entries = readdirSync(join(ROOT, dir), { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				const rel = `${dir}/${entry.name}`;
				if (entry.isDirectory()) {
					if (entry.name === "node_modules" || entry.name === "dist") continue;
					walk(rel);
					continue;
				}
				if (!/\.(?:ts|tsx|mjs|cjs|js)$/.test(entry.name)) continue;
				if (entry.name.includes(".test.")) continue;
				const text = readFileSync(join(ROOT, rel), "utf8");
				for (const m of text.matchAll(/(?:process\.env|env|envs|ENV)\.((?:KEEL|PI)_[A-Z0-9_]+)/g)) found.add(m[1]!);
			}
		};
		for (const root of [
			"server",
			"web",
			"shared",
			"bin",
			"desktop",
			"browser",
			"mobile",
			"plugins",
			"scripts",
			"keel-engine",
		])
			walk(root);

		const undocumented = [...found].filter((name) => !documented.has(name)).sort();
		expect(
			undocumented,
			`代码里读到、docs/env-vars.md 里没出现的变量——写进主表（默认值 + 作用），或先登记到 §「已知缺口」：\n${undocumented.join("\n")}`,
		).toEqual([]);

		const backlogStart = doc.indexOf("## 已知缺口");
		const retiredStart = doc.indexOf("## 已退役");
		expect(backlogStart, "docs/env-vars.md 的 §「已知缺口」被删了？").toBeGreaterThan(-1);
		const backlog = doc.slice(backlogStart, retiredStart > backlogStart ? retiredStart : undefined);
		const backlogNames = new Set([...backlog.matchAll(/`((?:KEEL|PI)_[A-Z0-9_]+)`/g)].map((m) => m[1]!));
		expect(
			backlogNames.size,
			`§「已知缺口」只许变少（当前上限 ${ENV_BACKLOG_MAX}）：先把新变量写进主表，或者把旧的欠账补完再登记新的`,
		).toBeLessThanOrEqual(ENV_BACKLOG_MAX);
	});
});

describe("文档结构", () => {
	it("docs/README.md 索引到的文档都存在", () => {
		const idx = readDoc("docs/README.md");
		for (const m of idx.matchAll(/\[[^\]\n]*\]\((\.\/[^)\s]+)\)/g)) {
			const target = m[1]!.split("#")[0]!;
			expect(existsSync(resolve(ROOT, "docs", target)), `docs/README.md → ${m[1]}`).toBe(true);
		}
	});
});
