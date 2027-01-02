import { textResult } from "../../keel-engine/src/index.js";
import type { HostToolEntry, ToolExposure } from "../../keel-engine/src/index.js";
import { hostAttachToolReadOnlyMeta } from "../readonly-bridge.js";
import type { InternalMcpToolDef } from "../universal/internal-mcp.js";
import type { KeelExternalTool } from "./keel-external-tool.js";
import { isTranscriptCardTool } from "../../shared/tool-surface.js";

function mapExternalExposure(exp?: KeelExternalTool["exposure"]): ToolExposure {
	if (exp === "direct" || exp === "model-only") return exp;
	if (exp === "deferred" || exp === "codemode" || exp === "hidden") return exp;
	return "codemode";
}

export function externalToolEntry(ext: KeelExternalTool): HostToolEntry {
	const absentExposure: ToolExposure = ext.namespace?.name?.startsWith("mcp__") ? "codemode" : "direct";
	const entry: HostToolEntry = {
		name: ext.name,
		description: ext.description || ext.label || ext.name,
		parameters: ext.parameters ?? { type: "object", properties: {} },
		namespace: ext.namespace?.name ?? (ext.pluginId ? `plugin__${ext.pluginId}` : "host"),
		exposure: ext.exposure ? mapExternalExposure(ext.exposure) : absentExposure,
		...(ext.promptGuidelines?.length ? { promptGuideline: ext.promptGuidelines.join(" ") } : {}),
		async run(args, execCtx) {
			try {
				const raw = await ext.execute(execCtx.callId, args, execCtx.signal);
				if (typeof raw === "string") return textResult(raw);
				if (raw && typeof raw === "object" && "content" in raw) {
					const content = (raw as { content?: unknown }).content;
					if (Array.isArray(content)) {
						const text = content
							.map((c) =>
								c && typeof c === "object" && "text" in c && typeof (c as { text?: unknown }).text === "string"
									? (c as { text: string }).text
									: "",
							)
							.filter(Boolean)
							.join("\n");
						return textResult(text || JSON.stringify(raw), Boolean((raw as { isError?: boolean }).isError));
					}
				}
				return textResult(JSON.stringify(raw ?? "ok"));
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				return textResult(`External tool "${ext.name}" failed: ${msg}`, true);
			}
		},
	};
	// 只读信任元数据挂在条目上：引擎 `toToolDef` 只抄形状不保留身份，注册表里的 ToolDef 读不到它；
	// 门禁在只读判定时按工具名把这份声明回传给宿主（`HostReadOnlyCall` 第四参）读 `readOnly` / `readOnlyHint` / `pluginId`。
	if (ext.readOnly !== undefined || ext.readOnlyHint !== undefined || ext.pluginId) {
		hostAttachToolReadOnlyMeta(entry, {
			...(ext.readOnly !== undefined ? { readOnly: ext.readOnly } : {}),
			...(ext.readOnlyHint !== undefined ? { readOnlyHint: ext.readOnlyHint } : {}),
			...(ext.pluginId ? { pluginId: ext.pluginId } : {}),
		});
	}
	return entry;
}

export function internalToolEntry(tool: InternalMcpToolDef): HostToolEntry {
	return {
		name: tool.name,
		description: tool.description || tool.name,
		parameters: tool.inputSchema,

		namespace: "host",

		...(isTranscriptCardTool(tool.name) ? { exposure: "model-only" as const } : {}),
		async run(args, execCtx) {
			const res = await tool.execute(args, execCtx.signal);
			return textResult(res.error ?? res.output ?? "", Boolean(res.error));
		},
	};
}

export function collectHostToolEntries(input: {
	readonly external: readonly KeelExternalTool[];
	readonly internal: readonly InternalMcpToolDef[];
}): HostToolEntry[] {
	const entries: HostToolEntry[] = [];
	for (const ext of input.external) {
		if (!ext?.name) continue;
		entries.push(externalToolEntry(ext));
	}
	for (const tool of input.internal) {
		if (!tool?.name) continue;
		entries.push(internalToolEntry(tool));
	}
	return entries;
}
