#!/usr/bin/env node
/**
 * 只发 npm 的一条命令发版（不碰桌面安装包）。
 *
 * 为什么要有它：推 `v*` tag 会同时触发 5 个 GitHub 工作流（npm / 桌面三平台 / 手机 arm64 运行时 /
 * 浏览器扩展 / Release 说明），一轮 60–90 分钟——而桌面安装包大部分时候根本没变。
 * 这里把「只发 npm」这条最常走的路压到**本地 1 分钟左右**：不推 tag ⇒ 一个工作流都不触发，
 * 桌面/手机/扩展三个产物原样不动（desktop-latest 频道只在真发桌面版时才滚动）。
 *
 * 用法：
 *   npm run ship:npm                  # patch（默认）；跑完 npm 上就有这一版（除非 registry 把发布暂存）
 *   npm run ship:npm -- minor         # 或 major / 显式 0.140.0
 *
 * 关于 2FA：本机用 ~/.npmrc 里的 token 发布，不会弹六位验证码——只有绑了验证器 App（TOTP）的账号才有
 * 那种码；绑的是安全密钥 / Passkey 时根本没有码，registry 会把这次发布放进暂存区，等批准才落库：
 *   npm stage list                 # 看有哪些暂存的版本
 *   npm stage approve <stage-id>   # 批准（按提示碰一下安全密钥）
 * 网页同样能批：npmjs.com → 账号设置 → Staged Packages 标签页。
 * 想彻底免掉 2FA / 暂存的等待：别用本机的 token，改走 GitHub OIDC——
 *   gh workflow run npm-release.yml --ref main
 * （只发 npm、不推 tag、不触发桌面/手机/扩展；约 10 分钟；本机 0 依赖）
 *
 * 选项：
 *   --dry-run      只打印计划（新版本、CHANGELOG 折叠预览、桌面壳是否需要重建），不动文件不发布
 *   --rehearse     演练整条链路：真构建真打包，但提交/推送跳过、npm publish 只 dry-run，结束还原文件
 *   --checks       发前跑 typecheck + 全量单测（默认跳过：main 上 CI 已经跑过）
 *   --native       连 native 产物（ffmpeg / desktop codec / device-p2p）一起重建（默认只在缺失时重建）
 *   --skip-build   复用现有 dist/ 与 web/dist/
 *   --tag          顺手打 tag 并推（会触发桌面/手机/扩展/说明 4 个工作流）
 *   --no-push      只发 npm + 本地提交，不 push
 *   --otp=NNNN     只有绑验证器 App（TOTP）才有 6 位码；安全密钥/Passkey 账号别传这个
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bumpPackageJson, bumpPackageLock, foldUnreleased, nextVersion } from "./lib/release-version.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";
const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const valueOf = (name) => {
	const inline = argv.find((a) => a.startsWith(`${name}=`));
	if (inline) return inline.slice(name.length + 1);
	const index = argv.indexOf(name);
	return index === -1 ? undefined : argv[index + 1];
};
const spec = argv.find((a) => !a.startsWith("--")) ?? "patch";
const otp = valueOf("--otp") ?? process.env.NPM_OTP ?? "";
const dryRun = flags.has("--dry-run");
const withChecks = flags.has("--checks");
const withNative = flags.has("--native");
const skipBuild = flags.has("--skip-build");
const pushTag = flags.has("--tag");
const noPush = flags.has("--no-push");
const rehearse = flags.has("--rehearse");

const startedAt = performance.now();

class ShipError extends Error {}
const fail = (message) => {
	throw new ShipError(message);
};
const step = (title) => console.log(`\n==> ${title}`);
const elapsed = () => `${((performance.now() - startedAt) / 1000).toFixed(1)}s`;

/**
 * Windows 上 npm / npx 是 .cmd 批处理，Node 只能经 shell 起；为了不触发
 * 「shell + args 数组」的注入告警（DEP0190），整条命令先拼成一个字符串再起。
 */
function commandLine(command, args) {
	const quote = (value) => (value.includes(" ") || value.includes('"') ? JSON.stringify(value) : value);
	return [command, ...args].map(quote).join(" ");
}

function run(command, args, options = {}) {
	return new Promise((done, reject) => {
		const stdio = options.quiet ? ["ignore", "pipe", "pipe"] : "inherit";
		const env = { ...process.env, ...options.env };
		const child = IS_WIN
			? spawn(commandLine(command, args), { cwd: options.cwd ?? repoRoot, stdio, env, shell: true })
			: spawn(command, args, { cwd: options.cwd ?? repoRoot, stdio, env, shell: false });
		let out = "";
		child.stdout?.on("data", (chunk) => (out += chunk));
		child.stderr?.on("data", (chunk) => (out += chunk));
		child.on("error", reject);
		child.on("exit", (code) => {
			if (code === 0) done(out.trim());
			else if (options.allowFail) done(null);
			else reject(new ShipError(`${command} ${args.join(" ")} 失败（code=${code}）：\n${out.trim()}`));
		});
	});
}

const git = (args, options = {}) => run("git", args, { quiet: true, ...options });

async function publishedOnRegistry(name, version) {
	try {
		const res = await fetch(`https://registry.npmjs.org/${name}/${version}`, {
			headers: { "cache-control": "no-cache" },
		});
		return res.ok;
	} catch {
		return false;
	}
}

/** 桌面壳相对「上一次真正发桌面版的 tag」变了没——变了才值得走完整发版。 */
async function desktopNeedsRebuild() {
	const out = await run("node", ["scripts/check-desktop-changed.mjs", "--json"], { quiet: true, allowFail: true });
	if (!out) return { known: false };
	try {
		const parsed = JSON.parse(out);
		return { known: true, shouldBuild: Boolean(parsed.shouldBuild), baseTag: parsed.baseTag, reason: parsed.reason };
	} catch {
		return { known: false };
	}
}

const pkgPath = join(repoRoot, "package.json");
const lockPath = join(repoRoot, "package-lock.json");
const changelogPath = join(repoRoot, "CHANGELOG.md");

async function main() {
	const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
	const version = nextVersion(pkg.version, spec);
	const tag = `v${version}`;

	step("发版前检查（并行）");
	const [branch, status, whoami, taken, desktop] = await Promise.all([
		git(["rev-parse", "--abbrev-ref", "HEAD"]),
		git(["status", "--porcelain"]),
		dryRun ? Promise.resolve("(dry-run 跳过)") : run("npm", ["whoami"], { quiet: true, allowFail: true }),
		publishedOnRegistry(pkg.name, version),
		desktopNeedsRebuild(),
	]);
	console.log(`  ${pkg.name} ${pkg.version} → ${version}（分支 ${branch}）`);
	if (!dryRun) {
		if (!whoami) fail("npm whoami 没返回账号：先 npm login");
		console.log(`  npm 账号：${whoami}`);
		if (status && !flags.has("--allow-dirty"))
			fail(`工作区有未提交改动，先提交再发版：\n${status.split("\n").slice(0, 10).join("\n")}`);
		if (branch !== "main") fail(`当前在 ${branch} 上；发版只在 main 上做`);
	}
	if (taken) fail(`npm 上已经有 ${pkg.name}@${version}：换个版本号（npm run ship:npm -- minor）`);
	const existingTag = await git(["rev-parse", "-q", "--verify", `refs/tags/${tag}`], { allowFail: true });
	if (existingTag) fail(`本地已有 tag ${tag}，先确认版本号`);
	const desktopLine = (info) =>
		info.known
			? info.shouldBuild
				? `  桌面壳有改动（对比 ${info.baseTag || "无基线"}，${info.reason}）→ 这次值得再走一遍完整发版`
				: `  桌面壳没变（对比 ${info.baseTag}）→ 只发 npm 就够，桌面安装包不用动`
			: "  （算不出桌面壳是否变化：没有 gh 或没有历史桌面版；不影响 npm 发版）";

	step("改写版本号与 CHANGELOG");
	const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
	const pkgText = readFileSync(pkgPath, "utf8");
	const lockText = readFileSync(lockPath, "utf8");
	const changelogText = readFileSync(changelogPath, "utf8");
	const foldedChangelog = foldUnreleased(changelogText, {
		version,
		date,
		repoSlug: "xing-shuyin/keel",
	});
	const nextPkg = bumpPackageJson(pkgText, version);
	const nextLock = bumpPackageLock(lockText, version);
	if (dryRun) {
		const preview = foldedChangelog.split("\n");
		const head = preview.findIndex((line) => line.startsWith(`## [${version}]`));
		const tail = preview.findIndex((line, index) => index > head && line.startsWith("## ["));
		console.log(`  package.json / package-lock.json 两处版本 → ${version}`);
		console.log(`  CHANGELOG.md 会折叠出（${tail - head} 行）：`);
		for (const line of preview.slice(head, tail).slice(0, 12)) console.log(`    ${line}`);
		console.log(desktopLine(desktop));
		console.log("\n（--dry-run：没有改文件、没有提交、没有发布；桌面壳判断只算已提交的改动）");
		return;
	}
	writeFileSync(pkgPath, nextPkg);
	writeFileSync(lockPath, nextLock);
	writeFileSync(changelogPath, foldedChangelog);
	await run("npx", ["prettier", "--write", "package.json", "package-lock.json", "CHANGELOG.md"], { quiet: true });
	console.log(`  package.json / package-lock.json 两处版本 → ${version}`);
	console.log(`  CHANGELOG.md 折叠出 ## [${version}] - ${date}`);

	if (withChecks) {
		step("发前校验：typecheck + 全量单测");
		await run("npm", ["run", "typecheck"]);
		await run("npx", ["vitest", "run"]);
	}

	step(rehearse ? `提交 chore(release): ${tag}（--rehearse：跳过，最后还原文件）` : `提交 chore(release): ${tag}`);
	if (rehearse) {
		console.log("  （演练模式：不提交、不推送）");
	} else {
		await git(["add", "package.json", "package-lock.json", "CHANGELOG.md"]);
		await git(["commit", "-m", `chore(release): ${tag}`]);
		console.log(`  ${await git(["log", "-1", "--pretty=%h %s"])}`);
		// 提交之后再看一次桌面壳（这时改动都在 HEAD 里，判断才准）
		console.log(desktopLine(await desktopNeedsRebuild()));
	}

	const nativeMissing = ["bin/ffmpeg", "bin/desktop-codec", "bin/device-p2p"].filter(
		(rel) => !existsSync(join(repoRoot, rel)),
	);
	if (!skipBuild) {
		step(withNative ? "重建 web + server + native 产物" : "重建 web + server");
		await run("npm", ["run", withNative ? "build:release" : "build"]);
		if (!withNative && nativeMissing.length > 0) {
			console.log(`  ! 缺 native 产物（${nativeMissing.join("、")}）：补建一次 build:release`);
			await run("npm", ["run", "build:release"]);
		}
	} else if (nativeMissing.length > 0) {
		fail(`--skip-build 但缺 native 产物（${nativeMissing.join("、")}）：先跑一次 npm run build:release`);
	}

	step("打包并发布到 npm");
	const publishArgs = ["scripts/publish-npm.mjs", "--fast-pack", "--skip-build", "--allow-dirty"];
	if (otp) publishArgs.push(`--otp=${otp}`);
	if (rehearse) publishArgs.push("--dry-run");
	await run("node", publishArgs);

	if (rehearse) {
		step("还原演练改动");
		writeFileSync(pkgPath, pkgText);
		writeFileSync(lockPath, lockText);
		writeFileSync(changelogPath, changelogText);
		console.log("  已还原 package.json / package-lock.json / CHANGELOG.md（还原的是进来时的内容，不会动别的改动）");
	}
	if (!noPush && !rehearse) {
		step("推 main（不推 tag：不触发桌面/手机/扩展工作流）");
		await run("git", ["push", "origin", branch]);
		if (pushTag) {
			step(`打 tag 并推 ${tag}（会触发 4 个工作流）`);
			await git(["tag", tag]);
			await git(["push", "origin", tag]);
		}
	}

	console.log(`\n✓ ${pkg.name}@${version} 发完了，用时 ${elapsed()}`);
	console.log(`  npm: https://www.npmjs.com/package/${pkg.name}/v/${version}`);
	if (!pushTag) {
		console.log("  桌面安装包没动（桌面壳没变就不需要发）。真发桌面版时再走 tag 或 npm run release:local。");
	}
}

const code = await main()
	.then(() => 0)
	.catch((error) => {
		console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
		if (error instanceof ShipError && !dryRun) {
			console.error(
				"  （如果版本号已经改了但没发出去：git checkout -- package.json package-lock.json CHANGELOG.md 回到干净状态）",
			);
		}
		return 1;
	});
process.exitCode = code;
