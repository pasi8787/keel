import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promptTemplateChipIndex } from "../../web/src/features/composer/prompt-tpl-slot";
import type { UiSlotEntry } from "../../web/src/ui-slots";

/**
 * 输入框提示词模板选择器（ComposerPromptTemplatePicker）静态源码守卫。
 *
 * 仓库惯例：UI 组件改动用源码断言守卫，不挂运行时依赖。这里守住三件事：
 * 1. 选择器复用 Dropdown / DropdownItem（搜索盒胶囊 + 搜索行独立齿轮按钮 + 模板行），不手搓菜单；
 *    搜索行是扁平容器（.dd-search-row 不带边框/背景），胶囊几何落在 .dd-search-box，
 *    对齐 UniversalModelPicker 的 .dd-model-toolbar 工具栏形态；
 * 2. 触发器是书签图标 + `.chip-sub` 模板名的胶囊，使用中加 `.active`；激活行的勾来自
 *    DropdownItem 内置 .active 标记（选择器不自绘 FiCheck 勾），点行经 appSend 发 apply_preset
 *    ——菜单里不做 token 预算输入（组合编辑仍归设置面板）；
 * 3. WorkspaceShell 只列 prompt 范围模板、活名走 activePromptTemplateName 单源，旧徽标组件已删除；
 *    `promptTemplatePickerTip` 在 en/zh 源与 12 个语言包里都存在。
 * 4. promptTemplateChipIndex 另有直接导入的行为用例（锚点/兜底/边界），且 ui-slots 的
 *    host:composer-thinking order 与助手的 ANCHOR_ORDER 交叉钉死，防单侧漂移。
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("ComposerPromptTemplatePicker source guard", () => {
	const picker = read("web/src/features/composer/ComposerPromptTemplatePicker.tsx");

	it("复用 Dropdown / DropdownItem 组件，不手搓菜单", () => {
		expect(picker).toMatch(/import \{ Dropdown, DropdownItem \} from "\.\.\/\.\.\/components\/Dropdown"/);
	});

	it("触发器是书签图标 + .chip-sub 模板名，使用中加 .active 强调", () => {
		expect(picker).toMatch(/FiBookmark/);
		expect(picker).toMatch(/className="chip-sub"/);
		expect(picker).toMatch(/chip prompt-tpl-picker/);
		expect(picker).toMatch(/activeName \? " active" : ""/);
	});

	it("点模板行经 appSend 发 apply_preset 并关闭菜单", () => {
		expect(picker).toMatch(/appSend\(\{ type: "apply_preset", name: tpl\.name \}\)/);
		expect(picker).toMatch(/setOpen\(false\)/);
	});

	it("激活行勾来自 DropdownItem 内置 .active 标记：选择器不自绘 FiCheck 勾（防止双勾回潮）", () => {
		// 非空洞守卫：重新引入自绘勾（任一形态）或丢掉 active 透传都会失败。
		expect(picker).not.toMatch(/FiCheck/);
		expect(picker).not.toMatch(/prompt-tpl-check/);
		expect(picker).toMatch(/active=\{active\}/);
	});

	it("菜单里不做 token 预算输入（组合编辑仍归设置面板）", () => {
		expect(picker).not.toMatch(/budget/i);
	});

	it("打开菜单不抢焦点：搜索框无 autoFocus", () => {
		expect(picker).not.toMatch(/autoFocus/);
	});

	it("搜索行是扁平 .dd-search-row，输入框包在独立 .dd-search-box 胶囊里（不再借用模型选择器的 .dd-model-search-box）", () => {
		expect(picker).toMatch(/dd-search-row/);
		expect(picker).toMatch(/dd-search-box/);
		expect(picker).not.toMatch(/dd-model-search-box/);
		expect(picker).toMatch(/className="dd-search"/);
	});

	it("搜索行结构：.dd-search-box 包住 FiSearch+输入框，齿轮按钮在胶囊之外、行之内", () => {
		const rowIdx = picker.indexOf('<div className="dd-search-row">');
		const boxOpenIdx = picker.indexOf('<div className="dd-search-box">', rowIdx);
		const boxCloseIdx = picker.indexOf("</div>", boxOpenIdx);
		expect(rowIdx).toBeGreaterThan(-1);
		expect(boxOpenIdx, "找不到 .dd-search-box 胶囊包裹").toBeGreaterThan(rowIdx);
		const iconIdx = picker.indexOf("<FiSearch />", boxOpenIdx);
		const inputIdx = picker.indexOf('className="dd-search"', boxOpenIdx);
		expect(iconIdx).toBeGreaterThan(boxOpenIdx);
		expect(iconIdx).toBeLessThan(boxCloseIdx);
		expect(inputIdx).toBeGreaterThan(boxOpenIdx);
		expect(inputIdx).toBeLessThan(boxCloseIdx);
		// 齿轮是行的直接子级：在胶囊闭合之后、模板列表之前
		const gearIdx = picker.indexOf('className="dd-search-gear"');
		expect(gearIdx).toBeGreaterThan(boxCloseIdx);
		expect(gearIdx).toBeLessThan(picker.indexOf("{filtered.length === 0"));
	});

	it("菜单内搜索框 placeholder 用 i18n key，不内嵌字面量", () => {
		expect(picker).toMatch(/placeholder=\{t\("promptTemplatePickerTip"\)\}/);
	});

	it("搜索行：过滤输入框之后是带边框齿轮按钮（dd-search-gear + FiSettings），设置入口不再走 dd-footer 底部行", () => {
		const rowIdx = picker.indexOf('<div className="dd-search-row">');
		const inputIdx = picker.indexOf('className="dd-search"');
		const gearIdx = picker.indexOf('className="dd-search-gear"');
		expect(rowIdx).toBeGreaterThan(-1);
		expect(inputIdx).toBeGreaterThan(rowIdx);
		expect(gearIdx).toBeGreaterThan(inputIdx);
		expect(picker).not.toMatch(/dd-footer/);
	});

	it("齿轮按钮：title 与 aria-label 都走 promptTemplateOpenSettingsTip（对齐 .dd-cap-filter-btn 双属性），点击关菜单并调 onOpenSettings", () => {
		const gearIdx = picker.indexOf('className="dd-search-gear"');
		const gearBtnEnd = picker.indexOf("</button>", gearIdx);
		expect(gearBtnEnd).toBeGreaterThan(gearIdx);
		const gearBlock = picker.slice(gearIdx, gearBtnEnd);
		expect(gearBlock).toMatch(/title=\{t\("promptTemplateOpenSettingsTip"\)\}/);
		expect(gearBlock).toMatch(/aria-label=\{t\("promptTemplateOpenSettingsTip"\)\}/);
		expect(gearBlock).toMatch(/<FiSettings \/>/);
		expect(gearBlock).toMatch(/setOpen\(false\)/);
		expect(gearBlock).toMatch(/onOpenSettings\(\)/);
	});

	it("齿轮按钮落在 dd-search-row 块内（模板列表在其后），样式已落 styles.css", () => {
		const gearIdx = picker.indexOf('className="dd-search-gear"');
		const gearBtnEnd = picker.indexOf("</button>", gearIdx) + "</button>".length;
		const rowCloseIdx = picker.indexOf("</div>", gearBtnEnd);
		const listIdx = picker.indexOf("{filtered.length === 0");
		expect(rowCloseIdx).toBeGreaterThan(-1);
		expect(listIdx).toBeGreaterThan(rowCloseIdx);
		const css = read("web/src/styles.css");
		expect(css).toMatch(/\.dd-search-gear \{/);
		expect(css).toMatch(/\.dd-search-gear:hover/);
	});

	it("触发器 tip：有激活模板用 promptTemplateComposerTip（带模板名），否则用 promptTemplatePickerTip", () => {
		expect(picker).toMatch(
			/activeName \? t\("promptTemplateComposerTip", \{ name: activeName \}\) : t\("promptTemplatePickerTip"\)/,
		);
	});
});

describe("WorkspaceShell integration guard", () => {
	const shell = read("web/src/app/WorkspaceShell.tsx");

	it("渲染 picker，传 prompt 范围模板与单源判定的活名", () => {
		expect(shell).toMatch(/<ComposerPromptTemplatePicker/);
		expect(shell).toMatch(/scope === "prompt"/);
		expect(shell).toMatch(/activePromptTemplateName\(/);
		expect(shell).toMatch(/activeName=\{activeTpl\}/);
		expect(shell).not.toMatch(/ComposerPromptTemplateChip/);
	});

	it("旧「使用中」徽标组件已删除", () => {
		let gone = false;
		try {
			read("web/src/features/composer/ComposerPromptTemplateChip.tsx");
		} catch {
			gone = true;
		}
		expect(gone).toBe(true);
	});
});

describe("ChatInput 模板 chip 落位守卫（prompt-tpl-slot）", () => {
	const chatInput = read("web/src/components/ChatInput.tsx");
	const helper = read("web/src/features/composer/prompt-tpl-slot.ts");

	it("ChatInput 经 prompt-tpl-slot 助手算插入下标（ChatInput 贴行数棘轮，落位逻辑不得回堆）", () => {
		expect(chatInput).toMatch(/import \{ promptTemplateChipIndex \} from "\.\.\/features\/composer\/prompt-tpl-slot"/);
		expect(chatInput).toMatch(/tplSlot: promptTemplateChipIndex\(groups\.start\)/);
	});

	it("wired 路径：chip 插在 start 切片两段之间，即 host:composer-thinking 之后", () => {
		expect(chatInput).toMatch(
			/composerGroups\.start\.slice\(0, composerGroups\.tplSlot\)\.map\(renderComposerEntry\)\}\s*\{promptTemplateChip\}\s*\{composerGroups\.start\.slice\(composerGroups\.tplSlot\)\.map\(renderComposerEntry\)\}/,
		);
	});

	it("fallback 路径：chip 紧跟合并的 ModelThinking 块之后", () => {
		// 先钉死三元锚点存在：内层 indexOf 若返回 -1 会被外层当 0 用，滑回文件头
		// 借更早的 ") : ("（如其他渲染分支）假通过。
		const wiredIdx = chatInput.indexOf(") : composerWired ? (");
		expect(wiredIdx, "composerWired 三元锚点缺失").toBeGreaterThan(-1);
		const fallbackStart = chatInput.indexOf(") : (", wiredIdx);
		expect(fallbackStart).toBeGreaterThan(wiredIdx);
		expect(chatInput.slice(fallbackStart)).toMatch(/compact\s*\/>\s*\{promptTemplateChip\}/);
	});

	it("助手锚定 host:composer-thinking；锚点隐藏时退到 order > 130 首个条目，再无则收尾", () => {
		expect(helper).toMatch(/export function promptTemplateChipIndex\(start: UiSlotEntry\[\]\): number/);
		expect(helper).toMatch(/"host:composer-thinking"/);
		expect(helper).toMatch(/= 130/);
		expect(helper).toMatch(/order > ANCHOR_ORDER/);
		expect(helper).toMatch(/start\.length/);
	});
});

describe("promptTemplateChipIndex 行为用例（直接导入纯函数，非源码守卫）", () => {
	// 助手只读 id/order 两个字段，其余按仓库单测惯例以最小对象冒充。
	const entry = (id: string, order: number): UiSlotEntry => ({ id, order }) as unknown as UiSlotEntry;
	const thinking = () => entry("host:composer-thinking", 130);

	it("锚点在场：插在 host:composer-thinking 正后方（anchorIdx + 1）", () => {
		const start = [entry("host:composer-model", 120), thinking(), entry("host:composer-claude-perm", 140)];
		expect(promptTemplateChipIndex(start)).toBe(2);
	});

	it("锚点隐藏：退到 order > 130 的首个条目前（order 排序输入）", () => {
		const start = [
			entry("host:composer-model", 120),
			entry("host:composer-claude-perm", 131),
			entry("host:composer-end", 150),
		];
		expect(promptTemplateChipIndex(start)).toBe(1);
	});

	it("锚点隐藏且无 order > 130 条目：收尾（恰好 130 不算超）", () => {
		const start = [entry("host:composer-model", 100), entry("host:composer-shadow", 130)];
		expect(promptTemplateChipIndex(start)).toBe(2);
	});

	it("空数组：返回 0", () => {
		expect(promptTemplateChipIndex([])).toBe(0);
	});

	it("锚点是最后一条：anchorIdx + 1 即 start.length，chip 落尾部", () => {
		const start = [entry("host:composer-model", 120), thinking()];
		expect(promptTemplateChipIndex(start)).toBe(start.length);
	});
});

describe("ui-slots ↔ prompt-tpl-slot 顺序交叉钉", () => {
	it("host:composer-thinking 的 order 与助手 ANCHOR_ORDER 数值一致（改一处必须同步另一处）", () => {
		const uiSlots = read("web/src/ui-slot-catalog.ts");
		const helper = read("web/src/features/composer/prompt-tpl-slot.ts");
		const idIdx = uiSlots.indexOf('id: "host:composer-thinking"');
		expect(idIdx).toBeGreaterThan(-1);
		const entryEnd = uiSlots.indexOf("},", idIdx);
		expect(entryEnd).toBeGreaterThan(idIdx);
		const slotsOrder = uiSlots.slice(idIdx, entryEnd).match(/order:\s*(\d+)/)?.[1];
		const anchorOrder = helper.match(/ANCHOR_ORDER = (\d+)/)?.[1];
		expect(slotsOrder, "ui-slots 条目块里找不到 order").toBeDefined();
		expect(anchorOrder, "prompt-tpl-slot.ts 里找不到 ANCHOR_ORDER").toBeDefined();
		expect(slotsOrder).toBe(anchorOrder);
	});
});

describe("模板选择器触发器尺寸守卫（styles.css）", () => {
	const css = read("web/src/styles.css");
	const ruleOf = () => {
		const start = css.indexOf(".inputbox .composer-tools-left .chip.prompt-tpl-picker {");
		expect(start).toBeGreaterThan(-1);
		return css.slice(start, css.indexOf("}", start));
	};

	it("触发器几何对齐相邻 .chip：不再自带 gap/padding/圆角/字号覆盖", () => {
		const rule = ruleOf();
		expect(rule).not.toMatch(/font-size:\s*var\(--fs-11\)/);
		expect(rule).not.toMatch(/border-radius:\s*14px/);
		expect(rule).not.toMatch(/gap:\s*4px/);
		expect(rule).not.toMatch(/padding:\s*0 8px/);
	});

	it("齿轮按钮是独立带边框方形按钮（对齐模型工具栏观感）：30×30 / border / radius 7px / bg-elev，不再透明无边框", () => {
		const start = css.indexOf(".dd-search-gear {");
		expect(start).toBeGreaterThan(-1);
		const rule = css.slice(start, css.indexOf("}", start));
		expect(rule).toMatch(/width: 30px/);
		expect(rule).toMatch(/height: 30px/);
		expect(rule).toMatch(/border: 1px solid var\(--border\)/);
		expect(rule).toMatch(/border-radius: 7px/);
		expect(rule).toMatch(/background: var\(--bg-elev\)/);
		expect(rule).not.toMatch(/border: none/);
		expect(rule).not.toMatch(/background: transparent/);
	});

	it(">560px 豁免保留：不被 `.composer-tools .chip` 方块化规则压成透明方块（≤560px 由下方无层级覆盖有意翻回方块）", () => {
		const rule = ruleOf();
		for (const prop of [
			/width: auto/,
			/height: auto/,
			/min-width: 0/,
			/max-width: 160px/,
			/flex: 0 1 auto/,
			/aspect-ratio: unset/,
			/white-space: nowrap/,
		]) {
			expect(rule).toMatch(prop);
		}
	});

	/* ≤560px 方块化覆盖必须无层级：基础豁免规则也无层级，@layer base 里的移动端规则压不过它，
	   覆盖只能同样落在无层级区（unlayered normal declarations 优先于 layered）。 */
	const mobileOverrideRule = () => {
		const marker = ".inputbox .composer-tools-left .chip.prompt-tpl-picker {";
		const baseStart = css.indexOf(marker);
		const overrideStart = css.lastIndexOf(marker);
		expect(baseStart).toBeGreaterThan(-1);
		// 同特异度下靠源码顺序取胜：覆盖必须排在基础豁免之后
		expect(overrideStart).toBeGreaterThan(baseStart);
		return css.slice(overrideStart, css.indexOf("}", overrideStart));
	};

	it("≤560px：触发器翻回与相邻按钮同格的方形几何，数值镜像相邻 .chip 填充规则而非新造", () => {
		const rule = mobileOverrideRule();
		for (const prop of [
			/width: 100%/,
			/height: 100%/,
			/min-width: 24px/,
			/max-width: 100%/,
			/min-height: 30px/,
			/align-self: center/,
			/padding: 0/,
			/justify-content: center/,
		]) {
			expect(rule, String(prop)).toMatch(prop);
		}
		// basis-0 + aspect-ratio + width:auto 会把宽度塌缩成窄条，禁止回退到旧配方
		expect(rule).not.toMatch(/flex: 1 1 0/);
		expect(rule).not.toMatch(/aspect-ratio: 1 \/ 1/);
	});

	it("≤560px 覆盖位于 ≤560px 媒体块内且无层级（层叠区内放覆盖压不过无层级基础豁免）", () => {
		const marker = ".inputbox .composer-tools-left .chip.prompt-tpl-picker {";
		const baseStart = css.indexOf(marker);
		const overrideStart = css.lastIndexOf(marker);
		const mediaStart = css.lastIndexOf("@media (max-width: 560px)", overrideStart);
		// 包含覆盖的媒体块必须晚于基础豁免（即落在无层级尾部区，而非 @layer base 内早先的移动端块）
		expect(mediaStart).toBeGreaterThan(baseStart);
		expect(css.slice(mediaStart, overrideStart)).not.toMatch(/@layer/);
	});

	it("名字隐藏仍由 ≤560px 的 display:none 驱动，方形化覆盖不新增宽度依赖", () => {
		expect(css).toMatch(
			/\.composer-tools \.chip > span\.chip-model,\s*\n\s*\.composer-tools \.chip > span\.chip-sub \{\s*\n\s*display: none;/,
		);
		const rule = mobileOverrideRule();
		expect(rule).not.toMatch(/width: 0/);
		expect(rule).not.toMatch(/overflow: hidden/);
	});
});

describe("promptTemplate picker i18n guard", () => {
	const files = [
		"web/src/i18n/messages/core/en.json",
		"web/src/i18n/messages/core/zh.json",
		...readdirSync(join(ROOT, "locales"))
			.filter((f) => f.endsWith(".json"))
			.map((f) => `locales/${f}`),
	];

	// 源文件（messages/core/*.json）是扁平 key；语言包（locales/*.json）把字符串挂在 strings 下。
	const dictOf = (rel: string) => {
		const parsed = JSON.parse(read(rel)) as Record<string, unknown>;
		return (parsed.strings ?? parsed) as Record<string, string>;
	};

	it("promptTemplatePickerTip / promptTemplateComposerTip / promptTemplateOpenSettingsTip 在 en/zh 源与 12 个语言包里都存在且非空", () => {
		for (const rel of files) {
			const dict = dictOf(rel);
			for (const key of [
				"promptTemplatePickerTip",
				"promptTemplateComposerTip",
				"promptTemplateOpenSettingsTip",
			] as const) {
				expect(typeof dict[key], rel).toBe("string");
				expect(dict[key].length, rel).toBeGreaterThan(0);
			}
			// 占位符完整性：composer tip 必须保留 {name}（模板名）
			expect(dict.promptTemplateComposerTip, rel).toContain("{name}");
		}
	});

	it("三个繁中包的 promptTemplatePickerTip 不含简体「词」（繁中包禁止简繁混用）", () => {
		// 术语惯例按包各自一致：zh-TW 历史用「範本」，zh-Hant / zh-HK 用「模板」。
		const expected: Record<string, string> = {
			"locales/zh-HK.json": "搜尋提示詞模板…",
			"locales/zh-Hant.json": "搜尋提示詞模板…",
			"locales/zh-TW.json": "搜尋提示詞範本…",
		};
		for (const rel of ["locales/zh-HK.json", "locales/zh-Hant.json", "locales/zh-TW.json"]) {
			const value = dictOf(rel).promptTemplatePickerTip;
			expect(value.includes("词"), rel).toBe(false);
			expect(value, rel).toBe(expected[rel]);
		}
	});

	it("topbar.css：.dd-search-row 已拍平，胶囊几何在无描边的 .dd-search-box（浅面 + 聚焦色环分层）", () => {
		const topbar = read("web/src/styles/topbar.css");
		const rowStart = topbar.indexOf(".dd-search-row {");
		expect(rowStart).toBeGreaterThan(-1);
		const rowRule = topbar.slice(rowStart, topbar.indexOf("}", rowStart));
		expect(rowRule).not.toMatch(/border/);
		expect(rowRule).not.toMatch(/background/);
		expect(rowRule).not.toMatch(/padding/);
		expect(rowRule).toMatch(/display: flex/);
		expect(rowRule).toMatch(/align-items: center/);
		const boxStart = topbar.indexOf(".dd-search-box {");
		expect(boxStart).toBeGreaterThan(-1);
		const boxRule = topbar.slice(boxStart, topbar.indexOf("}", boxStart));
		expect(boxRule).toMatch(/height: 30px/);
		expect(boxRule).toMatch(/border: 0/);
		expect(boxRule).toMatch(/border-radius: 9px/);
		expect(boxRule).toMatch(/background: color-mix/);
		expect(topbar).toMatch(/\.dd-search-box:focus-within \{/);
		expect(topbar).toMatch(/box-shadow: 0 0 0 1\.5px var\(--accent\)/);
	});
});

describe("sync-locales 简繁映射守卫", () => {
	it("COMMON_S2T 含「词→詞」，规则同步可转换单字「词」（opencc 未安装时依赖此表）", () => {
		const src = read("scripts/sync-locales.mjs");
		expect(src).toMatch(/\[\s*"词",\s*"詞"\s*\]/);
	});
});
