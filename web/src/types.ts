export type * from "../../shared/protocol";

import type { FileEntry, SessionRow } from "../../shared/protocol";
export type { FileEntry };

export interface SessionRowsFrame {
	requestId?: string;
	rows: SessionRow[];

	hasMore?: boolean;
}

export type ConnStatus = "connecting" | "open" | "closed";

export interface FileListing {
	path: string;
	parent: string | null;
	entries: FileEntry[];
	truncated: boolean;
	absolute?: boolean;
}

export interface FileContent {
	cwd?: string;
	path: string;
	name: string;
	kind: "image" | "video" | "audio" | "pdf" | "text" | "none";
	text: string;
	truncated: boolean;
	binary: boolean;
	lines: number;
	size: number;
}

export interface ToolStatus {
	toolCallId: string;
	toolName: string;
	isError: boolean;
	exitCode?: number;
	durationMs?: number;
}
