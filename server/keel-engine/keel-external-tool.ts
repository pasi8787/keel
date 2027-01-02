export interface KeelExternalTool {
	readonly pluginId?: string;
	/** 自报只读提示（与 pi `ToolDefinition.readOnlyHint` 同语义）：本身不构成只读，仅当用户信任该 `pluginId` 时才免弹窗。 */
	readonly readOnlyHint?: boolean;
	/** 已受信任的只读声明（与 pi `PluginAgentTool.readOnly` 同语义）：MCP 服务器 `trustReadOnly` 命中时由桥接层打上，免弹窗。 */
	readonly readOnly?: boolean;
	readonly name: string;
	readonly label?: string;
	readonly description: string;
	readonly promptGuidelines?: readonly string[];
	readonly parameters?: Record<string, unknown>;
	readonly namespace?: { readonly name: string };
	readonly exposure?: "direct" | "model-only" | "codemode" | "deferred" | "hidden";
	execute(toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> | unknown;
}
