#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractPlaceholders, readCatalog } from "./lib/i18n-catalog.mjs";
export { extractPlaceholders } from "./lib/i18n-catalog.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const I18N_FILE = "web/src/i18n/messages";
const LOCALES_DIR = "locales";

const PUNCT_RULES = [
	[/“([^”]*)”/g, "「$1」"],
	[/([一-鿿])\s?\(([^()]*[一-鿿][^()]*)\)/g, "$1（$2）"],
	[/([一-鿿]):\s?/g, "$1："],
	[/([一-鿿])\?/g, "$1？"],
];

const TRADITIONAL_CODES = new Set(["zh-TW", "zh-Hant", "zh-HK"]);

const COMMON_S2T = [
	["设置", "設定"],
	["配置", "配置"],
	["保存", "儲存"],
	["项目", "專案"],
	["默认", "預設"],
	["终端", "終端機"],
	["服务器", "伺服器"],
	["登录", "登入"],
	["鼠标", "滑鼠"],
	["插件", "外掛"],
	["用户", "使用者"],
	["信息", "資訊"],
	["支持", "支援"],
	["取消", "取消"],
	["确定", "確定"],
	["关闭", "關閉"],
	["复制", "複製"],
	["启用", "啟用"],
	["禁用", "停用"],
	["创建", "建立"],
	["删除", "刪除"],
	["编辑", "編輯"],
	["连接", "連線"],
	["刷新", "重新整理"],
	["视图", "檢視"],
	["搜索", "搜尋"],
	["词", "詞"],
	["网络", "網路"],
	["文件", "檔案"],
	["对话", "對話"],
	["历史", "歷史"],
	["帮助", "說明"],
];

function applyRules(str, rules) {
	let res = str;
	for (const rule of rules) {
		const [from, to] = rule;
		res = typeof from === "string" ? res.split(from).join(to) : res.replace(from, to);
	}
	return res;
}

async function loadOpenCc(repoRoot) {
	try {
		const openccMod = await import(pathToFileURL(join(repoRoot, "scripts/zh-tw-locale/opencc.mjs")).href);
		const OpenCC = openccMod.OpenCC;
		if (!OpenCC?.Converter) return null;

		const glossaryPath = join(repoRoot, "scripts/zh-tw-locale/glossary.mjs");
		const manualPath = join(repoRoot, "scripts/zh-tw-locale/manual.json");
		const twRules = existsSync(glossaryPath) ? await import(pathToFileURL(glossaryPath).href) : { pre: [], post: [] };
		const twManual = existsSync(manualPath) ? JSON.parse(readFileSync(manualPath, "utf8")) : {};
		const punctRules = Array.isArray(twRules.punct) && twRules.punct.length > 0 ? twRules.punct : PUNCT_RULES;

		const twBase = OpenCC.Converter({ from: "cn", to: "twp" });
		const hantBase = OpenCC.Converter({ from: "cn", to: "t" });
		const hkBase = OpenCC.Converter({ from: "cn", to: "hk" });

		const hkPost = [
			[/终端(?!机)/g, "终端机"],
			[/終端(?!機)/g, "終端機"],
			["登录", "登入"],
			["登錄", "登入"],
			["鼠标", "滑鼠"],
			["鼠標", "滑鼠"],
			["服务器", "伺服器"],
			["服務器", "伺服器"],
			["默认", "預設"],
			["默認", "預設"],
		];

		return {
			tw: (text, key) => {
				let r = applyRules(applyRules(twBase(applyRules(text, twRules.pre || [])), twRules.post || []), punctRules);
				const m = twManual[key];
				if (typeof m === "string") r = m;
				else if (Array.isArray(m)) {
					for (const [from, to] of m) {
						if (!r.includes(from)) {
							throw new Error(
								`[sync-locales] manual patch for "${key}": 找不到待替換文字 ${JSON.stringify(from)}，當前文本為：${JSON.stringify(r)}`,
							);
						}
						r = r.split(from).join(to);
					}
				}
				return r;
			},
			hant: (text) => applyRules(hantBase(text), punctRules),
			hk: (text) => applyRules(applyRules(hkBase(text), hkPost), punctRules),
		};
	} catch (err) {
		console.warn(
			`[sync-locales] 警告：OpenCC 未加载（${err?.message ?? "未知错误"}），` +
				`繁中包将回退到内置规则转换，可能有未转换的简体字残留。` +
				`建议安装：npm i -D opencc-js`,
		);
		return null;
	}
}

export async function syncLocales(options = {}) {
	const repoRoot = options.repoRoot || root;
	const dryRun = Boolean(options.dryRun);
	const checkOnly = Boolean(options.checkOnly);

	const refreshTraditional = Boolean(options.refreshTraditional);

	const localesDirPath = join(repoRoot, LOCALES_DIR);

	const { zh, en, translations } = readCatalog({ repoRoot });

	const warnings = [];
	const zhKeys = zh.order;
	const zhSet = new Set(zhKeys);

	const opencc = await loadOpenCc(repoRoot);

	const convertTraditional = (code, zhVal, key) => {
		if (code === "zh-TW")
			return opencc ? opencc.tw(zhVal, key) : applyRules(applyRules(zhVal, COMMON_S2T), PUNCT_RULES);
		if (code === "zh-Hant") return opencc ? opencc.hant(zhVal) : applyRules(applyRules(zhVal, COMMON_S2T), PUNCT_RULES);
		return opencc ? opencc.hk(zhVal) : applyRules(applyRules(zhVal, COMMON_S2T), PUNCT_RULES);
	};

	const packFiles = readdirSync(localesDirPath)
		.filter((f) => f.endsWith(".json"))
		.sort();

	const results = [];
	let totalAdded = 0;
	let totalPruned = 0;
	let totalReordered = 0;
	let totalUpdated = 0;

	for (const f of packFiles) {
		const filePath = join(localesDirPath, f);
		const raw = readFileSync(filePath, "utf8");
		const pack = JSON.parse(raw);
		const originalStrings = pack.strings || {};
		const originalKeys = Object.keys(originalStrings);
		const origKeySet = new Set(originalKeys);

		const addedKeys = [];
		const updatedKeys = [];
		const moduleStrings = translations.get(pack.code);
		const prunedKeys = originalKeys.filter((k) => !zhSet.has(k));
		let isReordered = false;

		const newStrings = Object.create(null);
		for (let i = 0; i < zhKeys.length; i++) {
			const k = zhKeys[i];
			if (originalKeys[i] !== k) {
				isReordered = true;
			}

			if (!origKeySet.has(k)) addedKeys.push(k);
			if (moduleStrings?.has(k)) {
				newStrings[k] = moduleStrings.get(k);
			} else if (origKeySet.has(k)) {
				let val = originalStrings[k];
				const zhVal = zh.map.get(k) || "";
				if (refreshTraditional && TRADITIONAL_CODES.has(pack.code) && val === zhVal) {
					const converted = convertTraditional(pack.code, zhVal, k);
					if (converted !== zhVal) val = converted;
				}
				const zhHolders = extractPlaceholders(zhVal);
				const valHolders = typeof val === "string" ? extractPlaceholders(val) : null;
				if (typeof val !== "string" || !val.length || JSON.stringify(zhHolders) !== JSON.stringify(valHolders)) {
					const enFallback = en.map.get(k);
					if (enFallback && JSON.stringify(extractPlaceholders(enFallback)) === JSON.stringify(zhHolders)) {
						val = enFallback;
					}
				}
				newStrings[k] = val;
			} else {
				const zhVal = zh.map.get(k) || "";
				const enVal = en.map.get(k) || zhVal;

				if (TRADITIONAL_CODES.has(pack.code)) {
					newStrings[k] = convertTraditional(pack.code, zhVal, k);
				} else {
					newStrings[k] = enVal;
				}
			}

			if (JSON.stringify(extractPlaceholders(newStrings[k])) !== JSON.stringify(extractPlaceholders(zh.map.get(k)))) {
				newStrings[k] = en.map.get(k);
			}
			if (origKeySet.has(k) && newStrings[k] !== originalStrings[k]) updatedKeys.push(k);
		}

		totalAdded += addedKeys.length;
		totalPruned += prunedKeys.length;
		if (isReordered) totalReordered++;

		totalUpdated += updatedKeys.length;
		const changed = addedKeys.length > 0 || prunedKeys.length > 0 || isReordered || updatedKeys.length > 0;
		results.push({
			file: f,
			code: pack.code,
			added: addedKeys,
			pruned: prunedKeys,
			updated: updatedKeys,
			reordered: isReordered,
			changed,
		});

		if (changed && !dryRun && !checkOnly) {
			const newPack = { ...pack, strings: newStrings };
			writeFileSync(filePath, JSON.stringify(newPack, null, "\t") + "\n", "utf8");
		}
	}

	const hasChanges = results.some((result) => result.changed);
	return {
		ok: !checkOnly || !hasChanges,
		totalAdded,
		totalPruned,
		totalReordered,
		totalUpdated,
		warnings,
		results,
		hasChanges,
	};
}

async function main() {
	const argv = process.argv.slice(2);
	const dryRun = argv.includes("--dry-run");
	const checkOnly = argv.includes("--check");
	const refreshTraditional = argv.includes("--refresh-traditional");

	if (argv.includes("-h") || argv.includes("--help")) {
		console.log("用法：node scripts/sync-locales.mjs [--dry-run] [--check]");
		console.log(
			`  （缺省）：以 ${I18N_FILE} 模块字典为准，自动补齐缺失 key、清理死 key、按 zh 键序重排并写回 12 个语言包`,
		);
		console.log("  --dry-run：只打印待改动内容，不写入文件");
		console.log("  --check：检查是否有不同步，若存在差异以状态码 1 退出（用于 CI）");
		console.log("  --refresh-traditional：把繁中三包中「逐字等于简中且转换有差别」的陈旧条目重新转换（真实译文保留）");
		return;
	}

	console.log(`[i18n:sync] 扫描 ${I18N_FILE} 与 locales/*.json ...`);
	const res = await syncLocales({ dryRun, checkOnly, refreshTraditional });

	for (const w of res.warnings) {
		console.warn(`\x1b[33m⚠  ${w}\x1b[0m`);
	}

	for (const r of res.results) {
		const statusParts = [];
		if (r.added.length > 0) statusParts.push(`+${r.added.length} 新增`);
		if (r.pruned.length > 0) statusParts.push(`-${r.pruned.length} 死key`);
		if (r.updated.length > 0) statusParts.push(`${r.updated.length} 文案/占位符更新`);
		if (r.reordered) statusParts.push(`顺序重排`);

		if (statusParts.length > 0) {
			console.log(` · ${r.code.padEnd(8)}: ${statusParts.join(", ")}`);
		}
	}

	if (!res.hasChanges) {
		console.log(`\x1b[32m✓ 12 个语言包已与 web/src/i18n.tsx 完全同步且键序一致。\x1b[0m`);
	} else if (dryRun) {
		console.log(
			`\x1b[36mi [dry-run] 发现差异：共 ${res.totalAdded} 个新增 key，${res.totalPruned} 个死 key，未写入文件。\x1b[0m`,
		);
	} else if (checkOnly) {
		console.error(`\x1b[31m✗ [check] 语言包存在未同步变动，请执行 npm run i18n:sync 自动对齐。\x1b[0m`);
		process.exit(1);
	} else {
		console.log(
			`\x1b[32m✓ 同步完成：共补齐 ${res.totalAdded} 个 key，清理 ${res.totalPruned} 个死 key，12 个语言包已格式化写回。\x1b[0m`,
		);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
