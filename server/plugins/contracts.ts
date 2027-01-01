import type { PluginAgentTool, PluginConversationSnapshot } from "../core/runtime/contracts/plugin.js";
export type { PluginAgentTool, PluginConversationSnapshot };
export type {
	PluginChatRequest,
	PluginConversationQuery,
	PluginNewChatRequest,
} from "../core/runtime/contracts/plugin.js";
export type { ConversationDeliveryPayload, ConversationDeliverySpec } from "../core/runtime/contracts/plugin.js";
export type { PluginRunEvent } from "../core/runtime/contracts/plugin.js";
export type { GateRecord, LoadedPlugin, PluginBgTask, PluginToolEvent, Sender } from "./loaded-plugin.js";
export type { PluginChatResult, PluginCommandDef, PluginNewChatResult } from "./host-contract.js";
export type { PluginConversationListItem, PluginHost, PluginHostFs, PluginMarkerDef } from "./host-contract.js";

export function copySnapshotForPlugins(snap: PluginConversationSnapshot): PluginConversationSnapshot {
	return {
		...snap,
		messages: snap.messages.map((m) => {
			try {
				return structuredClone(m);
			} catch {
				try {
					return JSON.parse(JSON.stringify(m)) as typeof m;
				} catch {
					return { ...m };
				}
			}
		}),
	};
}

export type PluginLoadScope = "all" | "alwaysOn";
export const PLUGIN_API_VERSION = 2;
export type AgentToolTable = Map<string, PluginAgentTool>;
export { PluginEffectStack, type PluginEffect } from "./effect-stack.js";
