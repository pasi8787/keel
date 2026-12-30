import type { Conversation } from "../kernel/conversation/index.js";
import { openTurnSession, type OpenedSession } from "../adapters/sdk/index.js";
import type { PromptRenderHost } from "../contracts/prompt-render.js";
import type { HostTurnContext } from "../contracts/host-tools.js";
import { resolveWorkspaceSessionDir } from "../remote-workspace.js";
import { transcriptPlacementOf } from "../domains/sessions/placement.js";
import type { TranscriptClaims, TranscriptLease, TranscriptOwner } from "./transcript-claims.js";

export interface SessionRegistryOptions {
	agentDir: string;

	clientId?: string;

	claims?: TranscriptClaims;

	dataDir?: string;

	toolsFor?(conversation: Conversation): readonly string[] | undefined;

	customToolsFor?(conversation: Conversation): readonly unknown[] | undefined;

	turnContextFor?(conversation: Conversation): HostTurnContext | undefined;

	botSessionDir?(botId: string): string | undefined;

	bindBotSession?(conversation: Conversation, opened: OpenedSession): Promise<void>;
	prepare?(conversation: Conversation): Promise<void>;

	uiContextOf?(conversation: Conversation): unknown;

	onOpened?(conversation: Conversation, opened: OpenedSession): void | Promise<void>;
	onClosed?(conversationId: string): void;
	onTransferred?(sourceRegistry: SessionRegistry, sourceId: string, targetId: string): void;
	onSessionFile?(conversation: Conversation, sessionFile: string): void;

	onCloseAll?(): void;

	replayToolGating?(conversationId?: string): void;
}

export class SessionUnavailableError extends Error {
	readonly code = "session_unavailable";

	constructor(conversationId: string, reason: string) {
		super(`conversation ${conversationId} cannot open a session: ${reason}`);
		this.name = "SessionUnavailableError";
	}
}

export class SessionHeldError extends Error {
	readonly code = "session_held";
	readonly owner: TranscriptOwner;

	constructor(owner: TranscriptOwner) {
		super("session file is already held by another client");
		this.name = "SessionHeldError";
		this.owner = owner;
	}
}

interface RegisteredSession {
	opened: OpenedSession;
	lease?: TranscriptLease;
}

export class SessionRegistry {
	private readonly byConversation = new Map<string, RegisteredSession>();
	private readonly inFlight = new Map<string, Promise<OpenedSession>>();

	private readonly turnContexts = new Map<string, HostTurnContext>();
	private disposed = false;
	private readonly options: SessionRegistryOptions;

	private promptRender: PromptRenderHost | undefined;

	constructor(options: SessionRegistryOptions) {
		this.options = options;
	}

	attachPromptRender(host: PromptRenderHost | undefined): void {
		this.promptRender = host;
	}

	has(conversationId: string): boolean {
		return this.byConversation.has(conversationId);
	}

	get(conversationId: string): OpenedSession | undefined {
		return this.byConversation.get(conversationId)?.opened;
	}

	turnContextSource(conversationId: string): HostTurnContext | undefined {
		return this.turnContexts.get(conversationId);
	}

	replayToolGating(conversationId?: string): void {
		this.options.replayToolGating?.(conversationId);
	}

	transferFrom(other: SessionRegistry, sourceId: string, targetId: string): OpenedSession | undefined {
		const entry = other.byConversation.get(sourceId);
		if (!entry) return undefined;

		if (this.byConversation.has(targetId)) return undefined;
		const { opened } = entry;
		const claims = this.options.claims ?? other.options.claims;
		const fromClient = other.options.clientId;
		const toClient = this.options.clientId;
		let nextLease = entry.lease;
		if (opened.sessionFile && claims && fromClient && toClient) {
			const toOwner: TranscriptOwner = { clientId: toClient, conversationId: targetId };

			if (entry.lease) {
				nextLease = entry.lease.transferTo(toOwner, opened);
			} else {
				const moved = claims.transferOrAdopt(
					opened.sessionFile,
					{ clientId: fromClient, conversationId: sourceId },
					toOwner,
					opened,
				);
				if (moved) {
					const adopted = claims.adopt(opened.sessionFile, toOwner, opened);
					if (adopted.ok) nextLease = adopted.lease;
				} else {
					nextLease = undefined;
				}
			}
			if (!nextLease) {
				throw new SessionHeldError(
					claims.ownerOf(opened.sessionFile) ?? { clientId: fromClient, conversationId: sourceId },
				);
			}
		}
		other.byConversation.delete(sourceId);
		this.byConversation.set(targetId, { opened, lease: nextLease });

		this.options.onTransferred?.(other, sourceId, targetId);
		other.options.onClosed?.(sourceId);
		return opened;
	}

	async ensure(conv: Conversation, options?: { cwd?: string }): Promise<OpenedSession> {
		const existing = this.byConversation.get(conv.id);
		if (existing) {
			const owner = this.ownerOf(conv);
			if (owner && conv.meta.sessionFile && this.options.claims) {
				const adopted = this.options.claims.adopt(conv.meta.sessionFile, owner, existing.opened);
				if (!adopted.ok) throw new SessionHeldError(adopted.owner);
				existing.lease ??= adopted.lease;
			}
			return existing.opened;
		}
		const pending = this.inFlight.get(conv.id);
		if (pending) return pending;
		const promise = this.openWithClaim(conv, options).finally(() => {
			if (this.inFlight.get(conv.id) === promise) this.inFlight.delete(conv.id);
		});
		this.inFlight.set(conv.id, promise);
		return promise;
	}

	private async openWithClaim(conv: Conversation, options?: { cwd?: string }): Promise<OpenedSession> {
		const file = conv.meta.sessionFile;
		const owner = this.ownerOf(conv);
		const claims = this.options.claims;
		if (!file || !owner || !claims) return this.openAndRegister(conv, options);
		const claimed = await claims.claim(file, owner, () => this.openAndRegister(conv, options));
		if (!claimed.ok) throw new SessionHeldError(claimed.owner);
		const entry = this.byConversation.get(conv.id);
		if (entry && !entry.lease) entry.lease = claimed.lease;
		return claimed.value as OpenedSession;
	}

	private ownerOf(conv: Conversation): TranscriptOwner | undefined {
		const clientId = this.options.clientId;
		return clientId ? { clientId, conversationId: conv.id } : undefined;
	}

	private async openAndRegister(conv: Conversation, options?: { cwd?: string }): Promise<OpenedSession> {
		if (this.disposed || !conv.acceptsTurns) {
			throw new SessionUnavailableError(conv.id, this.disposed ? "disposed" : `phase ${conv.phase}`);
		}
		await this.options.prepare?.(conv);
		if (this.disposed || !conv.acceptsTurns) {
			this.options.onClosed?.(conv.id);
			throw new SessionUnavailableError(conv.id, this.disposed ? "disposed" : `phase ${conv.phase}`);
		}
		const sessionCwd = resolveWorkspaceSessionDir(this.options.dataDir, options?.cwd ?? conv.meta.cwd);

		const placement = transcriptPlacementOf(
			conv,
			this.options.botSessionDir ? { botSessionDir: this.options.botSessionDir } : {},
		);
		const opened = await openTurnSession({
			cwd: sessionCwd,
			agentDir: this.options.agentDir,
			placement,
			sessionFile: conv.meta.sessionFile,
			...(this.options.dataDir ? { dataDir: this.options.dataDir } : {}),

			sessionId: conv.id,
			tools: this.options.toolsFor?.(conv),
			customTools: this.options.customToolsFor?.(conv),
			...(this.options.uiContextOf ? { uiContext: this.options.uiContextOf(conv) } : {}),
			...(conv.isRun ? { disableScheduleRuntime: true } : {}),

			...(this.promptRender && !conv.isRun
				? {
						promptRender: {
							...this.promptRender,
							conversationId: conv.id,
							botId: () => conv.meta.botId,
							agentProfile: () => conv.meta.agentProfile,
						},
					}
				: {}),
		});
		if (this.disposed || !conv.acceptsTurns) {
			opened.dispose();
			this.options.onClosed?.(conv.id);
			throw new SessionUnavailableError(conv.id, this.disposed ? "disposed" : `phase ${conv.phase}`);
		}
		if (opened.sessionFile && opened.sessionFile !== conv.meta.sessionFile) {
			conv.setSessionFile(opened.sessionFile);
			this.options.onSessionFile?.(conv, opened.sessionFile);
		}

		const owner = this.ownerOf(conv);
		let lease: TranscriptLease | undefined;
		if (opened.sessionFile && owner && this.options.claims) {
			const adopted = this.options.claims.adopt(opened.sessionFile, owner, opened);
			if (!adopted.ok) {
				opened.dispose();
				throw new SessionHeldError(adopted.owner);
			}
			if (!adopted.joined) lease = adopted.lease;
		}
		const cleanupFailure = () => {
			lease?.release();
			opened.dispose();
			this.options.onClosed?.(conv.id);
		};
		try {
			if (this.options.bindBotSession) await this.options.bindBotSession(conv, opened);
		} catch (error) {
			cleanupFailure();
			throw error;
		}
		if (this.disposed || !conv.acceptsTurns) {
			cleanupFailure();
			throw new SessionUnavailableError(conv.id, this.disposed ? "disposed" : `phase ${conv.phase}`);
		}
		this.byConversation.set(conv.id, { opened, lease });

		const turnContext = this.options.turnContextFor?.(conv);
		if (turnContext) this.turnContexts.set(conv.id, turnContext);
		try {
			await this.options.onOpened?.(conv, opened);
		} catch (error) {
			console.error("[session-registry] onOpened failed:", error);
		}
		return opened;
	}

	close(conversationId: string): void {
		const entry = this.byConversation.get(conversationId);
		if (!entry) return;
		this.byConversation.delete(conversationId);
		this.turnContexts.delete(conversationId);
		entry.lease?.release();
		try {
			entry.opened.dispose();
		} finally {
			this.options.onClosed?.(conversationId);
		}
	}

	closeAll(): void {
		this.disposed = true;
		for (const id of this.byConversation.keys()) this.close(id);
		const clientId = this.options.clientId;
		if (clientId) this.options.claims?.releaseClient(clientId);
		this.options.onCloseAll?.();
	}

	openCount(): number {
		return this.byConversation.size;
	}
}
