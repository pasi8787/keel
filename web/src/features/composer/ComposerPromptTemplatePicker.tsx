import { memo, useMemo, useState } from "react";
import { FiBookmark, FiSearch, FiSettings } from "react-icons/fi";
import { Dropdown, DropdownItem } from "../../components/Dropdown";
import { appSend } from "../../app-globals";
import { useT } from "../../i18n";
import { filterPromptTemplatesByName } from "../../prompt-template-active";

interface Props {
	/** prompt 范围模板全量（服务端回显设置为单源）。 */
	templates: { name: string }[];
	/** 当前「使用中」模板名；无则 null。 */
	activeName: string | null;
	/** 打开设置 → 系统提示词面板（搜索行右侧齿轮按钮）。 */
	onOpenSettings: () => void;
}

/**
 * 输入框工具栏提示词模板选择器（位于「思考等级」下拉之后；替代旧「使用中」徽标）。
 *
 * 触发器：闲置 = 书签图标胶囊；使用中 = 图标 + 模板名（.active 强调色，名字省略号落子 span）。
 * 菜单：搜索框 + 模板行（复用 Dropdown/DropdownItem；激活行的勾来自 DropdownItem 内置 .active 标记，
 * 不自绘勾），点行经 appSend 发 apply_preset 应用模板并关菜单；搜索行齿轮按钮跳设置面板。
 * 不做 token 预算输入——组合编辑仍归设置面板。
 * 打开菜单不自动聚焦搜索框——不从输入框抢焦点。
 */
export const ComposerPromptTemplatePicker = memo(function ComposerPromptTemplatePicker({
	templates,
	activeName,
	onOpenSettings,
}: Props) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const filtered = useMemo(() => filterPromptTemplatesByName(templates, query), [templates, query]);

	return (
		<Dropdown
			trigger={
				<>
					<FiBookmark />
					{activeName && <span className="chip-sub">{activeName}</span>}
				</>
			}
			triggerClassName={`chip prompt-tpl-picker${activeName ? " active" : ""}`}
			menuClassName="dd-menu-prompt-tpl"
			tip={activeName ? t("promptTemplateComposerTip", { name: activeName }) : t("promptTemplatePickerTip")}
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) setQuery("");
			}}
			align="left"
			direction="up"
		>
			<div className="dd-search-row">
				<div className="dd-search-box">
					<FiSearch />
					<input
						className="dd-search"
						type="text"
						placeholder={t("promptTemplatePickerTip")}
						value={query}
						onChange={(e) => setQuery(e.target.value)}
					/>
				</div>
				<button
					type="button"
					className="dd-search-gear"
					title={t("promptTemplateOpenSettingsTip")}
					aria-label={t("promptTemplateOpenSettingsTip")}
					onClick={() => {
						setOpen(false);
						onOpenSettings();
					}}
				>
					<FiSettings />
				</button>
			</div>
			{filtered.length === 0 ? (
				<div className="dd-loading">{t("promptTemplateEmpty")}</div>
			) : (
				filtered.map((tpl) => {
					const active = tpl.name === activeName;
					return (
						<DropdownItem
							key={tpl.name}
							active={active}
							title={tpl.name}
							onClick={() => {
								appSend({ type: "apply_preset", name: tpl.name });
								setOpen(false);
							}}
						>
							<span className="prompt-tpl-picker-name">{tpl.name}</span>
						</DropdownItem>
					);
				})
			)}
		</Dropdown>
	);
});
