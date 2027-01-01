/**
 * 插件文件系统门面（`host.fs`）的类型单源。
 *
 * 从 host-contract.ts 拆出：`PluginHost` 接口本身已到拆分棘轮上限（见 plugin-split.test.ts）。
 * 语义不变——相对路径走插件数据目录，`*Path` 系列走工作区已授权目录。
 */
export interface PluginHostFs {
	list(relDir?: string): Promise<{ name: string; type: "file" | "dir" }[]>;
	read(relPath: string): Promise<Buffer>;
	readText(relPath: string, maxBytes?: number): Promise<string>;
	write(relPath: string, data: string | Uint8Array): Promise<void>;
	remove(relPath: string): Promise<void>;
	stat(relPath: string): Promise<{ name: string; type: "file" | "dir"; size: number; mtime: number }>;
	mkdir(relDir: string): Promise<void>;
	append(relPath: string, data: string | Uint8Array): Promise<void>;
	glob(pattern: string, relDir?: string): Promise<string[]>;
	requestAccess(dir: string, reason?: string): Promise<boolean>;
	authorizedDirs(): string[];
	listPath(absDir: string): Promise<{ name: string; type: "file" | "dir" }[]>;
	readPath(absPath: string): Promise<Buffer>;
	readTextPath(absPath: string, maxBytes?: number): Promise<string>;
	writePath(absPath: string, data: string | Uint8Array): Promise<void>;
	removePath(absPath: string): Promise<void>;
	statPath(absPath: string): Promise<{ name: string; type: "file" | "dir"; size: number; mtime: number }>;
	mkdirPath(absDir: string): Promise<void>;
	appendPath(absPath: string, data: string | Uint8Array): Promise<void>;
	globPath(absDir: string, pattern: string): Promise<string[]>;
	watch(relPath: string, handler: (ev: { type: string; path: string }) => void): () => void;
}
