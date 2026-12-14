export const PROMPT_TOKENS = [
	"soul",
	"guidelines",
	"context",
	"tools",
	"markers",
	"skills",
	"cwd",
	"append",
	"plugin_dev",
] as const;

export const READONLY_PROMPT_SOURCES = ["tools", "markers", "plugin_dev", "context", "skills", "cwd"] as const;

export type PromptToken = (typeof PROMPT_TOKENS)[number];

export const DEFAULT_PROMPT_DISABLED: string[] = ["plugin_dev"];

export function isReadonlyPromptSource(token: string): boolean {
	return (READONLY_PROMPT_SOURCES as readonly string[]).includes(token);
}

export const LEGACY_PROMPT_TOKENS: readonly string[] = ["terminal", "persona", "pi_docs"];

export function isLegacyPromptToken(token: string): boolean {
	return LEGACY_PROMPT_TOKENS.includes(token);
}

export function isPromptToken(token: string): boolean {
	return (PROMPT_TOKENS as readonly string[]).includes(token);
}

export const DEFAULT_PROMPT_TEMPLATE = PROMPT_TOKENS.map((t) => `{{${t}}}`).join("\n\n");

const TOKEN_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

export function collectTemplateTokens(template: string): string[] {
	const out: string[] = [];
	for (const m of template.matchAll(TOKEN_RE)) {
		if (!out.includes(m[1])) out.push(m[1]);
	}
	return out;
}

export function effectiveTemplate(template: string | undefined): string {
	const t = (template ?? "").trim();
	return t || DEFAULT_PROMPT_TEMPLATE;
}

export function overrideOf(overrides: Record<string, string> | undefined, token: string): string {
	const v = overrides?.[token];
	return v && v.trim() ? v : "";
}

export function renderPromptTemplate(
	template: string,
	texts: Record<string, string>,
	overrides: Record<string, string> | undefined,
	disabled?: Set<string> | string[],
): string {
	const dis = disabled instanceof Set ? disabled : new Set(disabled ?? []);
	return effectiveTemplate(template).replace(TOKEN_RE, (full, name: string) => {
		if (dis.has(name)) return "";
		if (isLegacyPromptToken(name)) return "";
		const ov = overrideOf(overrides, name);
		const base = Object.prototype.hasOwnProperty.call(texts, name) ? (texts[name] ?? "") : undefined;
		if (name === "append") {
			const parts = [base, ov].filter((part): part is string => typeof part === "string" && part.trim().length > 0);
			return parts.length > 0 ? [...new Set(parts)].join("\n\n") : "";
		}
		if (ov) return ov;
		return base !== undefined ? base : full;
	});
}

export function renderDefaultPrompt(texts: Record<string, string>, disabled?: Set<string> | string[]): string {
	return renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, texts, undefined, disabled);
}

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/gu;

export function estimatePromptTokens(text: string): number {
	if (!text) return 0;
	const cjk = text.match(CJK_RE)?.length ?? 0;
	return Math.ceil(cjk + (text.length - cjk) / 4);
}

/** Overrides 规范化：剔除空值、trim、按 `k=v` 排序以 `|` 连接（顺序无关的等价比较）。 */
export function normalizePromptOverrides(overrides?: Record<string, string>): string {
	return Object.entries(overrides ?? {})
		.filter(([, v]) => v.trim())
		.map(([k, v]) => `${k}=${v.trim()}`)
		.sort()
		.join("|");
}

/** 禁用列表规范化：排序后以 `|` 连接（与顺序无关的等价比较）。 */
export function normalizePromptDisabled(list?: string[]): string {
	return [...(list ?? [])].sort().join("|");
}
