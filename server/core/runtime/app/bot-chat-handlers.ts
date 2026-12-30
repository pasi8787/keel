import type { BotChatPort } from "../contracts/bots.js";
import type { Conversation, ConversationRegistry } from "../kernel/conversation/index.js";
import type { DispatchSession } from "../engine-service.js";
import { createBotChatHandlers, type BotChatDispatch, type BotChatHandlers } from "../domains/bots/index.js";
import type { SessionSurface } from "./session-surface.js";

export type { BotChatHandlers };

export interface BotChatRuntime {
	readonly options: { readonly bots?: () => BotChatPort | undefined };

	readonly registry: ConversationRegistry<Conversation>;

	readonly cwd: string;

	handlers(): DispatchSession;

	surface(): SessionSurface;

	pushSettings(): void;
}

export function createBotChatHandlersFor(runtime: BotChatRuntime): BotChatHandlers {
	const dispatch = (): BotChatDispatch => {
		const session = runtime.handlers();
		return {
			emitNotice: (level, text, textEn) => session.emitNotice(level, text, textEn),
			setCwd: (path) => runtime.surface().workspace().setCwd(path),
			switchConversation: async (id) => {
				await session.switchConversation(id);
			},
			switchSession: (path) => runtime.surface().entity().switchSession(path),
			newChat: (preset, ephemeral, onReady, independent, botId) =>
				session.newChat(preset, ephemeral, onReady, independent, botId),
			flushSnapshot: (forceFull) => session.flushSnapshot(forceFull),
			pushSettings: () => runtime.pushSettings(),
			pushConversations: () => runtime.surface().conversations().push(),
		};
	};
	return createBotChatHandlers({
		registry: runtime.registry,
		dispatch,
		bots: () => runtime.options.bots?.(),
		cwd: () => runtime.cwd,
	});
}
