import { createSessionEditor, type EditSessionHost } from "../adapters/sdk/session-edits.js";
import type { AttachmentsPort } from "../contracts/attachments.js";
import type { SlashCommandActions, SlashCommandsPort, SlashThinkingLevel } from "../contracts/commands.js";
import type { TurnInput, TurnSubmitVerdict } from "../contracts/session.js";
import type { Conversation, ConversationRegistry } from "../kernel/conversation/index.js";
import type { TransportPort } from "../contracts/ports.js";
import type { WorkspacePort } from "../contracts/files.js";
import type { PromptAttachment, ServerMessage } from "../../../../shared/protocol.js";
import type { ClientSettings } from "../settings-schema.js";
import type { SnapshotPublisher } from "../domains/snapshots/index.js";
import { prepareUserTurn, type PreparedUserTurn } from "../domains/turns/index.js";
import { markQueuedCompaction } from "./session-compaction.js";
import { workspaceSwitchFailure } from "../domains/sessions/workspace.js";

export interface PromptEntrySessions {
	get(conversationId: string): { session: unknown } | undefined;
	ensure(conversation: Conversation): Promise<{ session: unknown }>;
}

export interface PromptEntryDeps {
	clientId: string;
	currentCwd?: () => string;
	registry: ConversationRegistry<Conversation>;

	isDisposed(): boolean;

	sessions?: PromptEntrySessions;
	transport: TransportPort;
	publisher: SnapshotPublisher;

	pushConversations(): void;

	markPrompted?(conversationId: string): void;

	feedTurn(input: string | TurnInput, queue?: boolean, target?: Conversation): Promise<void | TurnSubmitVerdict>;

	drainParked?(conversationId: string): Promise<boolean>;

	createConversation(
		init?: Partial<{ kind: "bot"; ephemeral: boolean; botId: string; botName: string; title: string }>,
	): Conversation;

	workspace(): WorkspacePort;
	setModel(modelId: string): Promise<void>;
	setThinking(level: SlashThinkingLevel): void;
	setPlanMode(enabled: boolean): Promise<void>;

	planModeOf(): boolean;
	refreshSessions(): Promise<void>;
	dispatchDelegate?(text: string): Promise<boolean>;
	slash?: () => SlashCommandsPort | undefined;
	attachments?: () => AttachmentsPort | undefined;

	clientSettings(): ClientSettings;
	getLang(): string;
	checkParallelWork?: (conv: Conversation | undefined) => void;
	restoreTrashedSession?(sessionFile: string): Promise<void>;
}

export interface PromptEntry {
	submit(
		text: string,
		attachments?: PromptAttachment[],
		queue?: boolean,
		clientId?: string,
		controllerId?: string,
	): Promise<TurnSubmitVerdict>;

	submitTo(
		conv: Conversation,
		text: string,
		attachments?: readonly PromptAttachment[],
		queue?: boolean,
		opts?: { clientId?: string; controllerId?: string; shared?: boolean; emit?: (msg: ServerMessage) => void },
	): Promise<TurnSubmitVerdict>;

	startNewChat(botId?: string, allowReuse?: boolean, botName?: string, ephemeral?: boolean): Conversation | undefined;
	publishNewChat(forceFull?: boolean): void;

	prepareUserTurn(
		text: string,
		attachments?: readonly PromptAttachment[],
		conv?: Conversation,
	): Promise<PreparedUserTurn>;
}

export function createPromptEntry(deps: PromptEntryDeps): PromptEntry {
	const notice = (level: "info" | "warning" | "error", text: string, textEn: string): void => {
		if (deps.transport.isClosed()) return;
		deps.transport.send({ type: "notice", level, text, textEn });
	};

	const isBlank = (conv: Conversation): boolean => {
		const opened = deps.sessions?.get(conv.id)?.session;
		if (opened) return ((opened as { messages?: readonly unknown[] }).messages?.length ?? 0) === 0;

		return !conv.meta.sessionFile;
	};

	const publishNewChat = (forceFull = true): void => {
		if (deps.isDisposed()) return;
		deps.pushConversations();
		deps.publisher.flush({ forceFull });
	};

	const startNewChat = (
		botId?: string,
		allowReuse = true,
		botName?: string,
		ephemeral = !allowReuse,
	): Conversation | undefined => {
		const active = deps.registry.activeConv();

		if (
			allowReuse &&
			!botId &&
			active &&
			active.meta.kind === "user" &&
			Boolean(active.ephemeral) === Boolean(ephemeral) &&
			isBlank(active)
		) {
			publishNewChat(true);
			return active;
		}

		const conv = deps.createConversation({
			...(botId ? { kind: "bot" as const, botId, ...(botName ? { botName, title: botName } : {}) } : {}),
			...(ephemeral ? { ephemeral: true } : {}),
		});
		return conv;
	};

	const prepareTurn = async (
		text: string,
		attachments?: readonly PromptAttachment[],
		conv: Conversation | undefined = deps.registry.activeConv(),
	): Promise<PreparedUserTurn> => {
		if (!attachments || attachments.length === 0 || deps.isDisposed()) {
			return { text, visibleText: text, images: [], queuedImages: [], attachments: [] };
		}
		const target = conv ?? deps.createConversation();
		const opened = deps.sessions ? await deps.sessions.ensure(target) : undefined;
		return prepareUserTurn({
			text,
			...(deps.attachments ? { port: deps.attachments() } : {}),
			ctx: {
				clientId: deps.clientId,
				cwd: target.meta.cwd,
				emit: (msg) => {
					if (!deps.transport.isClosed()) deps.transport.send(msg);
				},
				settings: deps.clientSettings(),
				getLang: () => deps.getLang(),
				...(opened ? { session: opened.session } : {}),
			},
			attachments,
			notice,
		});
	};

	async function submit(
		text: string,
		attachments?: PromptAttachment[],
		queue?: boolean,
		clientId?: string,
		controllerId?: string,
	): Promise<TurnSubmitVerdict> {
		if (deps.currentCwd && !deps.currentCwd()) {
			notice("error", "请先打开一个项目再开始对话。", "Please open a project before starting a conversation.");
			return { ok: false, error: "no project is open" };
		}
		const active = deps.registry.activeConv();
		if (active?.meta.readOnly) {
			notice(
				"error",
				"本会话为只读会话（仅供查看），不能继续发送消息。",
				"Bot transcripts are inspection-only outside their execution capability",
			);
			return { ok: false, error: `conversation ${active.id} is read-only` };
		}
		if (await execSlash(text)) return { ok: true };
		if (deps.dispatchDelegate && (await deps.dispatchDelegate(text))) return { ok: true };
		const prepared = await prepareTurn(text, attachments);
		if (active && deps.registry.activeConv()?.id !== active.id) {
			notice(
				"warning",
				"处理附件期间已切换对话，已取消本次发送",
				"Conversation changed while preparing attachments; message send cancelled",
			);
			return { ok: false, error: "conversation changed while preparing attachments" };
		}

		if (active) {
			deps.markPrompted?.(active.id);
			if (active.meta.sessionFile) await deps.restoreTrashedSession?.(active.meta.sessionFile);
		}
		deps.checkParallelWork?.(active);
		const turnInput = {
			...prepared,
			...(clientId ? { clientId } : {}),
			controllerId: controllerId ?? deps.clientId,
		};
		return (await deps.feedTurn(turnInput, queue)) ?? { ok: true };
	}

	async function submitTo(
		conv: Conversation,
		text: string,
		attachments?: readonly PromptAttachment[],
		queue?: boolean,
		opts?: { clientId?: string; controllerId?: string; shared?: boolean; emit?: (msg: ServerMessage) => void },
	): Promise<TurnSubmitVerdict> {
		if (deps.isDisposed()) return { ok: false, error: "core: client runtime is disposed" };
		if (conv.meta.readOnly) {
			throw new Error("本会话为只读会话（仅供查看），不能继续发送消息");
		}
		if ((!attachments || attachments.length === 0) && (await execSlash(text, conv, opts))) {
			return { ok: true };
		}
		const prepared = await prepareTurn(text, attachments, conv);
		deps.markPrompted?.(conv.id);
		if (conv.meta.sessionFile) await deps.restoreTrashedSession?.(conv.meta.sessionFile);
		deps.checkParallelWork?.(conv);
		const turnInput = {
			...prepared,
			...(opts?.clientId ? { clientId: opts.clientId } : {}),
			controllerId: opts?.controllerId ?? deps.clientId,
		};
		return (await deps.feedTurn(turnInput, queue, conv)) ?? { ok: true };
	}

	const SHARED_DISALLOWED_SLASH = new Set(["new", "cwd", "resume", "pi-web-ui:quit"]);

	async function execSlash(
		text: string,
		targetConv?: Conversation,
		opts?: { shared?: boolean; emit?: (msg: ServerMessage) => void },
	): Promise<boolean> {
		const isShared = Boolean(opts?.shared);
		const emit = (msg: ServerMessage): void => {
			if (opts?.emit) {
				opts.emit(msg);
				return;
			}
			if (!deps.transport.isClosed()) deps.transport.send(msg);
		};
		const trimmed = text.trim();
		if (isShared && trimmed.startsWith("/")) {
			const cmdName = trimmed.match(/^\/([^\s]*)/)?.[1] ?? "";
			if (SHARED_DISALLOWED_SLASH.has(cmdName)) {
				emit({
					type: "notice",
					level: "warning",
					text: `共享视图暂不支持 /${cmdName} 命令`,
					textEn: `/${cmdName} is not supported from a shared view`,
				});
				return true;
			}
		}
		const slash = deps.slash?.();
		if (!slash?.exec) return false;
		const resolveTargetConv = (): Conversation | undefined =>
			targetConv ?? (!isShared ? (deps.registry.activeConv() ?? deps.createConversation()) : undefined);
		const actions: SlashCommandActions = {
			clientId: deps.clientId,
			...(opts?.emit ? { emit: opts.emit } : {}),
			...(isShared ? { allowPluginCommands: false } : {}),
			newChat: async () => {
				if (isShared || deps.isDisposed()) return false;
				return startNewChat() !== undefined;
			},
			prompt: async (next) => {
				if (targetConv) await submitTo(targetConv, next, undefined, undefined, opts);
				else await submit(next);
			},
			setCwd: async (path) => {
				if (isShared) return;
				try {
					await deps.workspace().setCwd(path);
				} catch (error) {
					const { text, textEn } = workspaceSwitchFailure(error);
					emit({ type: "notice", level: "error", text, textEn });
				}
			},
			setModel: (modelId) => deps.setModel(modelId),
			setThinking: (level) => deps.setThinking(level),

			reload: async () => {
				const conv = resolveTargetConv();
				if (!conv) throw new Error("目标会话不存在");
				const opened = deps.sessions ? await deps.sessions.ensure(conv) : undefined;
				if (opened) await createSessionEditor(opened.session as unknown as EditSessionHost).reload();
			},

			compact: async (instructions) => {
				const conv = resolveTargetConv();
				if (!conv) return;
				const opened = deps.sessions ? await deps.sessions.ensure(conv) : undefined;
				const session = opened?.session as { compact?: (i?: string) => Promise<unknown> | unknown } | undefined;
				if (!session?.compact) {
					emit({
						type: "notice",
						level: "warning",
						text: "当前引擎不支持手动上下文压缩",
						textEn: "Current engine does not support manual context compaction",
					});
					return;
				}
				markQueuedCompaction(conv, "manual");
				deps.publisher.request();
				try {
					const result = (await session.compact(instructions)) as { tokensBefore?: number } | undefined;
					const before = typeof result?.tokensBefore === "number" ? result.tokensBefore : undefined;
					emit({
						type: "notice",
						level: "info",
						text: before ? `已压缩上下文（压缩前 ${before} tokens）` : "已压缩上下文",
						textEn: before ? `Context compacted (was ${before} tokens)` : "Context compacted",
					});
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					emit({
						type: "notice",
						level: "error",
						text: `上下文压缩失败：${message}`,
						textEn: `Context compaction failed: ${message}`,
					});
				} finally {
					conv.setCompaction(null);
					deps.publisher.request();
					void deps.drainParked?.(conv.id);
				}
			},
			refreshSessions: () => deps.refreshSessions(),
			setPlanMode: (enabled) => deps.setPlanMode(enabled),
			getPlanMode: () => deps.planModeOf(),
			ensureSession: async () => {
				const conv = resolveTargetConv();
				if (!conv) return undefined;
				const opened = deps.sessions ? await deps.sessions.ensure(conv) : undefined;
				return opened?.session;
			},
		};
		const handled = await slash.exec(text, actions);

		if (handled && !deps.isDisposed()) deps.publisher.flush({ forceFull: false });
		return handled;
	}

	return { submit, submitTo, startNewChat, prepareUserTurn: prepareTurn, publishNewChat };
}
