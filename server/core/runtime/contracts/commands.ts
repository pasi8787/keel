export type SlashThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | (string & {});

export interface SlashCommandActions {
	clientId: string;
	emit?(msg: import("../../../../shared/protocol.js").ServerMessage): void;
	allowPluginCommands?: boolean;

	newChat(): Promise<boolean | void>;

	prompt(text: string): Promise<void>;
	setCwd(path: string): Promise<void>;
	setModel(modelId: string): Promise<void>;
	setThinking(level: SlashThinkingLevel): void;
	refreshSessions(): Promise<void>;
	compact?(instructions?: string): Promise<void>;
	renameSession?(name: string): Promise<void> | void;
	reload?(): Promise<void>;
	afterReload?(): void;
	setPlanMode?(enabled: boolean): Promise<void> | void;
	getPlanMode?(): boolean;

	ensureSession?(): Promise<unknown>;

	onQuit?(): boolean;
}

export interface SlashCommandsPort {
	push(): Promise<void> | void;

	exec?(text: string, actions: SlashCommandActions): Promise<boolean>;
}

export interface SlashCommandSinks {
	emit(msg: import("../../../../shared/protocol.js").ServerMessage): void;
	cwd(): string;
	getSession(): unknown;

	pluginCommands?(): readonly unknown[];
}
