import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import * as tar from "tar";
import { expandNpmFileList } from "./npm-filelist.mjs";
import { entryModeFor, inspectNpmTarball } from "./npm-tarball.mjs";

/**
 * 不打 `npm pack` 的打包器：自己算清单 + 一次 `tar --gzip -1` 成型，权限位在写 tar 头时直接给对。
 *
 * 对比老路（npm pack 16s + 解压再压缩 10s）：131 MB 的包 25.6s → ~5s。
 * 清单正确性靠 `expandNpmFileList` 的规则，包的正确性靠 `inspectNpmTarball`（缺 bin / 缺依赖 / 缺可执行位都报）。
 */

const GZIP_LEVEL = 1;
const MAGIC_BYTES = 5;

function magicOf(path) {
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(MAGIC_BYTES);
		const read = readSync(fd, buffer, 0, MAGIC_BYTES, 0);
		return buffer.subarray(0, read);
	} finally {
		closeSync(fd);
	}
}

export async function packNpmFast({ root, destination, gzipLevel = GZIP_LEVEL }) {
	const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const files = expandNpmFileList({ root, pkg });
	if (destination) mkdirSync(destination, { recursive: true });
	const outDir = destination ? resolve(root, destination) : root;
	const filename = `${pkg.name.replace(/^@[^/]+\//, "")}-${pkg.version}.tgz`;
	const file = join(outDir, filename);

	await tar.create(
		{
			file,
			cwd: root,
			prefix: "package",
			portable: true,
			follow: false,
			gzip: { level: gzipLevel },
			onWriteEntry: (entry) => {
				// tar 的 prefix 是写头时才拼的，这里 entry.path 还是包内相对路径
				const rel = String(entry.path);
				// 只有 bin/ 下的可执行文件需要看文件头判权限，别去 open 其它文件
				const magic = rel.startsWith("bin/") ? magicOf(join(root, rel)) : Buffer.alloc(0);
				entry.mode = entryModeFor(`package/${rel}`, magic);
				entry.uid = 0;
				entry.gid = 0;
				entry.uname = "";
				entry.gname = "";
			},
		},
		files,
	);

	const buffer = readFileSync(file);
	return {
		file,
		filename,
		size: statSync(file).size,
		changes: [],
		inspection: inspectNpmTarball(buffer),
		fileCount: files.length,
	};
}
