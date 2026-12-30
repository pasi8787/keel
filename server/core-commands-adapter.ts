import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { SlashCommandActions, SlashCommandSinks, SlashCommandsPort } from "./core/runtime/contracts/commands.js";
import { SlashCommandsService, parseSlash, type SlashHost } from "./slash-commands.js";
import { runTurn } from "./session-turns.js";
import type { PluginCommandDef } from "./plugins.js";

function pluginCommandOf(defs: readonly unknown[], name: string): PluginCommandDef | undefined {
	for (const raw of defs) {
		const def = raw as Partial<PluginCommandDef> | null;
		if (def && typeof def.name === "string" && def.name === name && typeof def.run === "function") {
			return def as PluginCommandDef;
		}
	}
	return undefined;
}

export function createCoreSlashCommands(sinks: SlashCommandSinks): SlashCommandsPort {
	const session = (): AgentSession | undefined => sinks.getSession() as AgentSession | undefined;
	const pluginDefs = (): readonly unknown[] => sinks.pluginCommands?.() ?? [];

	const publishService = (): SlashCommandsService =>
		new SlashCommandsService({
			emit: (msg) => sinks.emit(msg),
			cwd: () => sinks.cwd(),
			getSession: () => session() as AgentSession,
			...(sinks.pluginCommands ? { pluginCommands: () => [...pluginDefs()] as PluginCommandDef[] } : {}),
			newChat: async () => true,
			setModel: async () => {},
			setCwd: async () => {},
			setThinking: () => {},
			getSupportedThinkingLevels: () => session()?.getAvailableThinkingLevels?.(),
			refreshSessions: async () => {},
		});

	const execService = (actions: SlashCommandActions): SlashCommandsService => {
		const emit = actions.emit ?? ((msg) => sinks.emit(msg));
		return new SlashCommandsService({
			emit,
			cwd: () => sinks.cwd(),
			getSession: () => session() as AgentSession,
			...(sinks.pluginCommands ? { pluginCommands: () => [...pluginDefs()] as PluginCommandDef[] } : {}),
			newChat: async () => actions.newChat(),
			prompt: (text) => actions.prompt(text),
			setModel: (modelId) => actions.setModel(modelId),
			setCwd: (path) => actions.setCwd(path),
			setThinking: (level) => actions.setThinking(level),
			getSupportedThinkingLevels: () => session()?.getAvailableThinkingLevels?.(),
			refreshSessions: () => actions.refreshSessions(),
			...(actions.renameSession ? { renameSession: (name: string) => actions.renameSession?.(name) } : {}),
			...(actions.compact
				? { compact: (instructions?: string) => actions.compact?.(instructions) ?? Promise.resolve() }
				: {}),
			...(actions.reload ? { reload: () => actions.reload?.() ?? Promise.resolve() } : {}),
			...(actions.afterReload ? { afterReload: () => actions.afterReload?.() } : {}),
			...(actions.setPlanMode ? { setPlanMode: (enabled: boolean) => actions.setPlanMode?.(enabled) } : {}),
			...(actions.getPlanMode ? { getPlanMode: () => actions.getPlanMode?.() === true } : {}),
			...(actions.onQuit ? { onQuit: () => actions.onQuit?.() === true } : {}),
			execExtensionCommand: async (name, args) => {
				const target = ((await actions.ensureSession?.()) ?? session()) as AgentSession | undefined;
				if (!target?.extensionRunner?.getCommand?.(name)) return false;
				await runTurn(target, args ? `/${name} ${args}` : `/${name}`);
				return true;
			},
			execPluginCommand: async (name, args) => {
				if (actions.allowPluginCommands === false) return false;
				const def = pluginCommandOf(pluginDefs(), name);
				if (!def) return false;
				try {
					const result = await def.run(args, { clientId: actions.clientId });
					if (typeof result === "string" && result.trim()) {
						emit({ type: "notice", level: "info", text: result, textEn: result });
					}
				} catch (err) {
					emit({
						type: "notice",
						level: "error",
						text: `插件命令 /${name} 执行失败：${(err as Error).message}`,
						textEn: `Plugin command /${name} failed: ${(err as Error).message}`,
					});
				}
				return true;
			},
		} as SlashHost);
	};

	return {
		push: () => publishService().push(),
		exec: async (text, actions) => {
			const parsed = parseSlash(text);
			if (!parsed) return false;
			return execService(actions).exec(parsed.name, parsed.args);
		},
	};
}
