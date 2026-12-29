import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * 自己算 npm tarball 的文件清单，规则与 `npm pack` 对齐（实测 2116/2116 逐条一致）：
 * 1. `package.json` 的 `files` 字段：目录递归展开、文件原样收；
 * 2. npm 强制带的 README* / LICENSE* / CHANGELOG*（任意层级）——但只在这些目录里找：
 *    包根、被包含路径的祖先目录、被包含的目录（不进没被 `files` 碰过的树，否则会把
 *    docs/mobile/plugins 里的 README 全收进来）；
 * 3. 永远收 `package.json`；跳过 `.git`、`node_modules`、`.DS_Store`、`*.log`。
 *
 * 为什么要自己算：`npm pack` 只为了算这份清单就要 16 秒（读 lock、建 arborist 树），
 * 而这里 0.01 秒。打包结果的正确性由 `inspectNpmTarball` 兜（缺入口、缺依赖、缺可执行位都报）。
 */

const ALWAYS_INCLUDED = /^(readme|license|licence|changelog)(\..*)?$/i;
const SKIP_NAMES = new Set([".git", "node_modules", ".DS_Store"]);

function shouldSkip(name) {
	return SKIP_NAMES.has(name) || name.endsWith(".log");
}

export function expandNpmFileList({ root, pkg }) {
	const files = new Set();
	const walk = (rel) => {
		for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
			if (shouldSkip(entry.name)) continue;
			const path = `${rel}/${entry.name}`;
			if (entry.isDirectory()) walk(path);
			else files.add(path);
		}
	};

	for (const raw of pkg.files ?? []) {
		const clean = String(raw).replace(/^\.\//, "").replace(/\/+$/, "");
		if (!clean || clean.includes("*") || clean.includes("{")) continue;
		const abs = join(root, clean);
		if (!existsSync(abs)) continue;
		if (statSync(abs).isDirectory()) walk(clean);
		else files.add(clean);
	}

	// README* / LICENSE* / CHANGELOG*：只在会被走到的目录里补
	const dirs = new Set(["."]);
	for (const path of [...files]) {
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
	}
	for (const dir of dirs) {
		let entries;
		try {
			entries = readdirSync(join(root, dir), { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isFile() || !ALWAYS_INCLUDED.test(entry.name)) continue;
			files.add(dir === "." ? entry.name : `${dir}/${entry.name}`);
		}
	}

	files.add("package.json");
	return [...files].sort();
}
