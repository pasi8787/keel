import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateNpmVersion } from "./lib/npm-version.mjs";

const REGISTRY = "https://registry.npmjs.org";

function parseArgs(argv) {
	const out = { tag: undefined, quiet: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--quiet") out.quiet = true;
		else if (a === "--tag") out.tag = argv[++i];
		else if (a.startsWith("--tag=")) out.tag = a.slice(6);
	}
	return out;
}

async function fetchRegistryDoc(name) {
	const url = `${REGISTRY}/${name.startsWith("@") ? name.replace("/", "%2F") : encodeURIComponent(name)}`;
	const response = await fetch(url, { headers: { "cache-control": "no-cache" } });
	if (response.status === 404) return { doc: null, networkError: null };
	if (!response.ok) return { doc: null, networkError: `registry 返回 HTTP ${response.status}` };
	return { doc: await response.json(), networkError: null };
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = parseArgs(process.argv.slice(2));
const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const version = args.tag ? String(args.tag).replace(/^v/, "") : pkg.version;

if (!args.quiet) console.log(`==> 校验 ${pkg.name}@${version} 是否已发布到 npm`);

let fetched;
try {
	fetched = await fetchRegistryDoc(pkg.name);
} catch (error) {
	console.error(`✗ 访问 registry 失败：${error instanceof Error ? error.message : String(error)}`);
	console.error("  （网络问题不代表发版失败；稍后重跑或手动 npm view 确认）");
	process.exit(1);
}
if (fetched.networkError) {
	console.error(`✗ ${fetched.networkError}（不代表发版失败；稍后重跑或手动 npm view 确认）`);
	process.exit(1);
}

const result = evaluateNpmVersion({ name: pkg.name, version, doc: fetched.doc });
if (result.ok) {
	if (!args.quiet) console.log(`✓ npm 已是最新（${pkg.name}@${version}，latest = ${result.latest}）`);
	process.exit(0);
}

console.error("✗ npm 上缺少当前版本：");
for (const problem of result.problems) console.error(`  · ${problem}`);
console.error("\n  刚发完的话：没有 6 位验证码（绑的是安全密钥/Passkey）时，registry 会把发布放进暂存区，");
console.error("  十几分钟内这里都 404（0.127.1 实测 ~23 分钟落库）——不是发失败，别重试（409）。");
console.error("  去批准：npm stage list → npm stage approve <stage-id>（或 npmjs.com → 账号设置 → Staged Packages）；");
console.error("  想彻底免掉 2FA/暂存：gh workflow run npm-release.yml --ref main（走 OIDC，只发 npm）。");
process.exit(1);
