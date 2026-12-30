export interface FilesPort {
	listFiles(relPath?: string): Promise<void>;
	searchFiles(query: string, reqId: number, scope?: string): Promise<void>;
	readFile(relPath: string): Promise<void>;
	writeFile(relPath: string, text: string, baseCwd?: string): Promise<void>;
	uploadFile(relDir: string, name: string, data: string, uploadId?: string): Promise<void>;

	makeDir(input: string): Promise<string | null>;
	createEntry(dir: string, name: string, kind: "file" | "dir"): Promise<void>;
	renameEntry(path: string, newName: string): Promise<void>;
	deleteEntry(path: string): Promise<void>;
	copyEntry(src: string, destDir: string, move?: boolean): Promise<void>;
	revealEntry(path: string): Promise<void>;
	openDefaultEntry(path: string): Promise<void>;
	completePath(input: string): Promise<void>;

	scmQuery(
		kind: "status" | "history" | "filediff" | "commit",
		reqId: number,
		arg?: { path?: string; hash?: string },
	): Promise<void>;
}

export interface WorkspacePort {
	setCwd(path: string, options?: { openRecent?: boolean }): Promise<void>;
	setWorkspaceRoots(roots?: string[]): Promise<void>;
}
