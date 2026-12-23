import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 输入框模板选择器跳设置时展开「提示词模板」折叠区——状态链源码守卫。
 *
 * 链路：App 持唯一布尔状态 settingsPromptTemplatesOpen（不进 use-workspace-navigation）；
 * WorkspaceShell 的 ComposerPromptTemplatePicker 跳设置时置 true（与 setSettingsInitialSection("prompt") 同处），
 * AppModals 把值经 initialShowTemplates 透传给 SettingsModal → PromptTab 的 showTemplates 初值；
 * AppModals 的每个关闭路径（onSwitchToTerminal / onClose）都把状态复位为 false；
 * App.tsx 自身的关闭路径（onOpenManageModels）同样必须成对复位，禁泄漏 stale true 到下一次普通打开。
 *
 * 仓库惯例：UI 组件改动用源码断言守卫，不挂运行时依赖。
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("settingsPromptTemplatesOpen 状态链", () => {
	const app = read("web/src/App.tsx");
	const shell = read("web/src/app/WorkspaceShell.tsx");
	const modals = read("web/src/app/AppModals.tsx");
	const nav = read("web/src/app/use-workspace-navigation.tsx");
	const types = read("web/src/components/settings/types.ts");
	const settingsModal = read("web/src/components/SettingsModal.tsx");
	const promptTab = read("web/src/components/settings/PromptTab.tsx");

	it("App 是唯一状态源：useState(false) 声明，且不经 use-workspace-navigation 中转", () => {
		expect(app).toMatch(/const \[settingsPromptTemplatesOpen, setSettingsPromptTemplatesOpen\] = useState\(false\);/);
		expect(nav).not.toMatch(/settingsPromptTemplatesOpen/);
	});

	it("App 把值+setter 传给 AppModals、只把 setter 传给 WorkspaceShell", () => {
		expect(app).toMatch(/settingsPromptTemplatesOpen=\{settingsPromptTemplatesOpen\}/);
		// setter 恰好两处：WorkspaceShell（picker 置 true）与 AppModals（关闭复位）
		expect(app.match(/setSettingsPromptTemplatesOpen=\{setSettingsPromptTemplatesOpen\}/g)).toHaveLength(2);
	});

	it("WorkspaceShell：接口声明 + 解构，picker 跳设置时与 prompt 分区同处置 true", () => {
		expect(shell).toMatch(/setSettingsPromptTemplatesOpen: \(open: boolean\) => void;/);
		expect(shell).toMatch(/setSettingsPromptTemplatesOpen,\n/);
		expect(shell).toMatch(
			/setSettingsInitialSection\("prompt"\);\n\s*setSettingsPromptTemplatesOpen\(true\);\n\s*setSettingsOpen\(true\);/,
		);
	});

	it("AppModals：值经 initialShowTemplates 透传给 SettingsModal", () => {
		expect(modals).toMatch(/settingsPromptTemplatesOpen: boolean;/);
		expect(modals).toMatch(/setSettingsPromptTemplatesOpen: \(open: boolean\) => void;/);
		expect(modals).toMatch(/initialShowTemplates=\{settingsPromptTemplatesOpen\}/);
	});

	it("AppModals：两个关闭路径（onSwitchToTerminal / onClose）都复位为 false，且仅此两处", () => {
		expect(modals).toMatch(
			/onSwitchToTerminal=\{\(\) => \{\n\s*setSettingsOpen\(false\);\n\s*setSettingsPromptTemplatesOpen\(false\);\n\s*openTerminalDrawer\(\);\n\s*\}\}/,
		);
		expect(modals).toMatch(
			/onClose=\{\(\) => \{\n\s*setSettingsOpen\(false\);\n\s*setSettingsPromptTemplatesOpen\(false\);\n\s*\}\}/,
		);
		expect(modals.match(/setSettingsPromptTemplatesOpen\(false\)/g)).toHaveLength(2);
	});

	it("App.tsx：所有 setSettingsOpen(false) 关闭路径都成对复位 setSettingsPromptTemplatesOpen(false)", () => {
		// 不变式：任何关闭 settings 的路径都必须复位，否则 picker 跳进来后关闭 → stale true 泄漏到下一次普通打开。
		const closes = app.match(/setSettingsOpen\(false\)/g) ?? [];
		const resets = app.match(/setSettingsPromptTemplatesOpen\(false\)/g) ?? [];
		expect(closes.length).toBeGreaterThan(0);
		expect(resets.length).toBe(closes.length);
		// 具体钉住 onOpenManageModels 这条路径。
		expect(app).toMatch(
			/onOpenManageModels=\{\(\) => \{\n\s*setSettingsOpen\(false\);\n\s*setSettingsPromptTemplatesOpen\(false\);\n\s*setManageModelsOpen\(true\);\n\s*\}\}/,
		);
	});

	it("SettingsModalProps 声明 initialShowTemplates，SettingsModal 透传给 PromptTab", () => {
		expect(types).toMatch(/initialShowTemplates\?: boolean;/);
		expect(settingsModal).toMatch(/initialShowTemplates,\n/);
		expect(settingsModal).toMatch(/initialShowTemplates=\{initialShowTemplates\}/);
	});

	it("PromptTab：showTemplates 初值由 initialShowTemplates 决定，缺省收起", () => {
		expect(promptTab).toMatch(/initialShowTemplates\?: boolean;/);
		expect(promptTab).toMatch(/useState\(initialShowTemplates \?\? false\)/);
	});
});
