import { CoreEngineNotReadyError } from "../../contracts/core-engine-errors.js";
import type { FilesPort, WorkspacePort } from "../../contracts/files.js";

export interface FilesHandlersOptions {
	files?: () => FilesPort | undefined;

	workspace?: () => WorkspacePort | undefined;
}

export interface FilesHandlers {
	listFiles(path?: string): Promise<void>;
	searchFiles(query: string, reqId: number, scope?: string): Promise<void>;
	readFile(path: string): Promise<void>;
	writeFile(path: string, text: string, baseCwd?: string): Promise<void>;
	uploadFile(dirPath: string, name: string, data: string, uploadId?: string): Promise<void>;
	makeDir(path: string, setAsCwd?: boolean): Promise<void>;
	createEntry(dir: string, name: string, kind: "file" | "dir"): Promise<void>;
	renameEntry(path: string, newName: string): Promise<void>;
	deleteEntry(path: string): Promise<void>;
	copyEntry(src: string, destDir: string, move?: boolean): Promise<void>;
	revealEntry(path: string): Promise<void>;
	openDefaultEntry(path: string): Promise<void>;
	completePath(path: string): Promise<void>;
	scmQuery(
		kind: "status" | "history" | "filediff" | "commit",
		reqId: number,
		arg?: { path?: string; hash?: string },
	): Promise<void>;
	setCwd(path: string): Promise<void>;
	setWorkspaceRoots(roots?: string[]): Promise<void>;
}

export function createFilesHandlers(options: FilesHandlersOptions): FilesHandlers {
	const files = (what: string): FilesPort => {
		const port = options.files?.();
		if (!port) throw new CoreEngineNotReadyError(what);
		return port;
	};
	const workspace = (what: string): WorkspacePort => {
		const port = options.workspace?.();
		if (!port) throw new CoreEngineNotReadyError(what);
		return port;
	};

	return {
		listFiles: (path) => files("listFiles").listFiles(path),
		searchFiles: (query, reqId, scope) => files("searchFiles").searchFiles(query, reqId, scope),
		readFile: (path) => files("readFile").readFile(path),
		writeFile: (path, text, baseCwd) => files("writeFile").writeFile(path, text, baseCwd),
		uploadFile: (dirPath, name, data, uploadId) => files("uploadFile").uploadFile(dirPath, name, data, uploadId),
		createEntry: (dir, name, kind) => files("createEntry").createEntry(dir, name, kind),
		renameEntry: (path, newName) => files("renameEntry").renameEntry(path, newName),
		deleteEntry: (path) => files("deleteEntry").deleteEntry(path),
		copyEntry: (src, destDir, move) => files("copyEntry").copyEntry(src, destDir, move),
		revealEntry: (path) => files("revealEntry").revealEntry(path),
		openDefaultEntry: (path) => files("openDefaultEntry").openDefaultEntry(path),
		completePath: (path) => files("completePath").completePath(path),
		scmQuery: (kind, reqId, arg) => files("scmQuery").scmQuery(kind, reqId, arg),

		makeDir(path: string, setAsCwd?: boolean): Promise<void> {
			const port = files("makeDir");
			if (setAsCwd !== true) return port.makeDir(path).then(() => undefined);
			const target = workspace("makeDir.setAsCwd");
			return port.makeDir(path).then(async (created) => {
				if (!created) return;
				await target.setCwd(created);
			});
		},

		setCwd: (path) => workspace("setCwd").setCwd(path),
		setWorkspaceRoots: (roots) => workspace("setWorkspaceRoots").setWorkspaceRoots(roots),
	};
}
