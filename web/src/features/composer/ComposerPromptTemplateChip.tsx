import { HostIcon } from "../../host-icon";
import { useT } from "../../i18n";

/**
 * 输入框左下角的「使用中」提示词模板徽标：点击直达设置 → 系统提示词。
 *
 * 从 `ChatInput.tsx` 抽出（行数棘轮只许降，见 frontend-arch-guard 测试）：
 * `ChatInput` 只透传「现在要不要显示这个徽标」，判定单源在
 * `web/src/prompt-template-active.ts`，名字由 WorkspaceShell 从服务端回显设置注入。
 * 徽标文案全走 i18n（`promptTemplateComposerTip`），名字是用户数据，
 * 不进 i18n-hardcoded-guard 的扫描范围。
 */
export function ComposerPromptTemplateChip({ name, onOpen }: { name: string; onOpen: () => void }) {
	const t = useT();
	const tip = t("promptTemplateComposerTip", { name });
	return (
		<button type="button" className="btn prompt-tpl-chip" title={tip} aria-label={tip} onClick={onOpen}>
			<HostIcon name="file" />
			<span className="prompt-tpl-chip-name">{name}</span>
		</button>
	);
}
