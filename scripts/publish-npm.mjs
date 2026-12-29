import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { capture, npmCall, publishArgv, runCollect } from "./lib/npm-cli.mjs";
import { packAndNormalize, PackageError } from "./lib/npm-pack.mjs";
import { packNpmFast } from "./lib/npm-fast-pack.mjs";
import { describeNpmTarball } from "./lib/npm-tarball.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const value = (name) => {
	const inline = args.find((arg) => arg.startsWith(`${name}=`));
	if (inline) return inline.slice(name.length + 1);
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
};
const otp = value("--otp") ?? process.env.NPM_OTP ?? "";
const dryRun = args.includes("--dry-run");
const allowDirty = args.includes("--allow-dirty");
const skipBuild = args.includes("--skip-build");
const fastPack = args.includes("--fast-pack");
const outDir = value("--out");
const STAGED_WAIT_MS = Number(process.env.NPM_STAGED_WAIT_MS ?? 6 * 60 * 1000);
/** 暂存发布的批准入口：CLI 最省事，网页在账号设置的 Staged Packages 标签页。 */
const APPROVE_HINT =
	"npm stage list → npm stage approve <stage-id>（或 npmjs.com → 账号设置 → Staged Packages 标签页，批准时按提示碰一下安全密钥）";
/** 只有绑了验证器 App 的账号才有 6 位码；安全密钥 / Passkey 的 2FA 是「碰一下」，没有码可填。 */
const NO_CODE_HINT = "6 位验证码只在绑了验证器 App（TOTP）时才有；绑的是安全密钥/Passkey 时没有码，批准就是碰一下密钥";
/** 完全不用 2FA 的路子：GitHub OIDC 可信发布（仓库已配好 npm-release.yml）。 */
const OIDC_HINT =
	"想彻底跳过 2FA / 暂存：git push 后在仓库跑 gh workflow run npm-release.yml --ref main（只发 npm，不推 tag、不动桌面）";

const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const name = pkg.name;
const version = pkg.version;
const tag = `v${version}`;

class PublishError extends Error {}

function step(title) {
	console.log(`\n==> ${title}`);
}

function fail(message) {
	throw new PublishError(message);
}

const git = (argv) => ({ command: "git", argv, shell: false, cwd: repoRoot });

async function publishedOnRegistry() {
	try {
		const response = await fetch(`https://registry.npmjs.org/${name}/${version}`, {
			headers: { "cache-control": "no-cache" },
		});
		return response.ok;
	} catch {
		return false;
	}
}

async function waitForStagedPublish() {
	const started = Date.now();
	while (Date.now() - started < STAGED_WAIT_MS) {
		if (await publishedOnRegistry()) return true;
		process.stdout.write(".");
		await new Promise((done) => setTimeout(done, 15_000));
	}
	console.error(`\n✗ 等了 ${Math.round(STAGED_WAIT_MS / 60000)} 分钟仍未落库。`);
	console.error(`  批准入口：${APPROVE_HINT}`);
	console.error("  或者等它自己完成后再发下一版（期间重试只会 409）。");
	return false;
}

async function main() {
	if (otp && !/^\d{6,8}$/.test(otp)) fail("OTP 应该只是一串 6–8 位数字。");

	step(`${name}@${version} 发布前检查`);
	const who = await capture(npmCall(["whoami"], { cwd: repoRoot }));
	if (!who) fail("npm whoami 没有返回账号，先确认已登录（npm login）。");
	console.log(`  账号：${who}`);

	const dirty = await capture(git(["status", "--porcelain"]));
	if (dirty && !allowDirty && !dryRun) {
		console.error(dirty.split("\n").slice(0, 15).join("\n"));
		fail("工作区有未提交改动：npm 包打的是工作区，会和 tag / 提交对不上。先提交，或加 --allow-dirty。");
	}

	const tagSha = await capture(git(["rev-parse", "-q", "--verify", `refs/tags/${tag}`]));
	if (!tagSha) console.warn(`  ! 本地没有 ${tag} 这个 tag：确认版本号是否已经升过、要不要先打 tag。`);
	else console.log(`  tag ${tag} → ${tagSha.slice(0, 9)}`);

	if (await publishedOnRegistry()) {
		console.log(`\n✓ registry 上已经有 ${name}@${version}，无需重复发布。`);
		return 0;
	}

	if (!otp && !dryRun) {
		console.log(`\n  ! 没有提供 OTP（NPM_OTP 或 --otp=）：${NO_CODE_HINT}。`);
		console.log("    没有码的话 registry 会把这次发布放进暂存区，要等人批准才落库。");
		console.log(`    批准：${APPROVE_HINT}`);
		console.log(`    ${OIDC_HINT}`);
	}

	step(skipBuild ? "构建（--skip-build：复用现有 dist/）" : "构建发布产物");
	if (!skipBuild) {
		const build = await runCollect(npmCall(["run", "build:release"], { cwd: repoRoot }));
		if (build.code !== 0) fail("构建失败，先修好再用 --skip-build 跳过重复构建。");
	}

	step("打包并归一化 bin 可执行位");
	const destination = outDir ? resolve(repoRoot, outDir) : mkdtempSync(join(tmpdir(), "pi-npm-pack-"));
	let packed;
	try {
		const packStarted = performance.now();
		packed = fastPack
			? await packNpmFast({ root: repoRoot, destination })
			: await packAndNormalize({ root: repoRoot, destination });
		console.log(
			`  打包用时 ${((performance.now() - packStarted) / 1000).toFixed(1)}s（${fastPack ? "fast-pack：自算清单 + 单次 tar" : "npm pack + 归一化"}）`,
		);
	} catch (error) {
		fail(error instanceof PackageError ? error.message : String(error));
	}
	for (const line of describeNpmTarball(packed)) console.log(line);
	console.log(`  → ${packed.file}`);
	if (packed.inspection.problems.length) fail("打出的 tarball 不满足发布要求，见上面的 ✗ 行。");

	step(`npm publish ${packed.filename}${dryRun ? "（dry-run）" : ""}`);
	// npm 在上传期间**一个字节都不打印**，146 MB 的包慢速上行要好几分钟——看着像卡死，很容易被 Ctrl-C 掐掉，
	// 结果就是「日志停在 Publishing to …、registry 上什么都没有、连暂存都没有」。这里自己打心跳，别让人以为死了。
	const sizeMb = (packed.size / 1024 / 1024).toFixed(0);
	if (!dryRun) {
		console.log(
			`  正在上传 ${sizeMb} MB 到 registry……npm 上传期间不打印任何东西，慢速上行要几分钟，**别按 Ctrl-C**（中断了要重传整个包）。`,
		);
	}
	const uploadStartedAt = Date.now();
	const heartbeat = dryRun
		? undefined
		: setInterval(() => {
				console.log(`  …已上传 ${Math.round((Date.now() - uploadStartedAt) / 1000)}s（${sizeMb} MB，还在传，别中断）`);
			}, 15_000);
	const result = await runCollect(npmCall(publishArgv(packed.file, { otp, dryRun }), { cwd: repoRoot }));
	if (heartbeat) clearInterval(heartbeat);
	if (!dryRun) console.log(`  上传/发布往返耗时 ${((Date.now() - uploadStartedAt) / 1000).toFixed(0)}s`);

	if (result.code === 0) {
		if (dryRun) {
			console.log(`\n✓ dry-run 完成：发布时会传 ${packed.file}（${(packed.size / 1024 / 1024).toFixed(1)} MB）`);
			return 0;
		}

		if (await publishedOnRegistry()) {
			console.log(`\n✓ 已发布 ${name}@${version}`);
			return 0;
		}
		step("npm 接受了这次发布，但 registry 里还看不见（staged）");
		console.log(`  这不是失败：staged 队列要一会儿才落库（0.127.1 实测 ~23 分钟）。`);
		console.log(`  别重试——staged 记录还在时重发只会 409；要立刻可见就去批准：`);
		console.log(`  ${APPROVE_HINT}`);
		console.log(`  ${OIDC_HINT}`);
		if (await waitForStagedPublish()) {
			console.log(`\n✓ ${name}@${version} 已落库`);
			return 0;
		}
		console.log(`\n! 暂时仍不可见（staged 可能还在等人批）。发布本身已被接受，不要再跑一次。`);
		return 0;
	}

	if (/previously staged version/i.test(result.out)) {
		step("这次发布被 registry 暂存（staged），等待落库");
		console.log(`  期间重试只会拿到 409；批准入口：${APPROVE_HINT}`);
		if (await waitForStagedPublish()) {
			console.log(`\n✓ ${name}@${version} 已落库`);
			return 0;
		}
		return 1;
	}

	if (/cannot publish over the previously published versions/i.test(result.out)) {
		fail(`${name}@${version} 已经发布过了；要么升版本号，要么确认线上版本。`);
	}

	fail("npm publish 失败，看上面的输出定位原因。");
}

const code = await main().catch((error) => {
	if (error instanceof PublishError) console.error(`\n✗ ${error.message}`);
	else console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
	return 1;
});
process.exitCode = code;
