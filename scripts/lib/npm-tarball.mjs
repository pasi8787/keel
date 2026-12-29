import { builtinModules } from "node:module";
import { gunzipSync, gzipSync } from "node:zlib";

const BLOCK = 512;
const FILE_TYPE = "0";
const EXECUTABLE_MODE = 0o755;
const BIN_ROOT = "package/bin/";

const gzipped = (buffer) => buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;

function decode(tarball) {
	return gzipped(tarball)
		? { compressed: true, buffer: gunzipSync(tarball) }
		: { compressed: false, buffer: Buffer.from(tarball) };
}

function readCString(field) {
	const end = field.indexOf(0);
	return field.subarray(0, end === -1 ? field.length : end).toString("latin1");
}

function readNumber(field) {
	if (field[0] & 0x80) {
		let value = 0;
		for (let index = 1; index < field.length; index++) value = value * 256 + field[index];
		return value;
	}
	const value = Number.parseInt(readCString(field).trim() || "0", 8);
	return Number.isFinite(value) ? value : 0;
}

function readName(header) {
	const name = readCString(header.subarray(0, 100));
	const prefix = readCString(header.subarray(345, 500));
	return header.subarray(257, 262).toString("latin1") === "ustar" && prefix ? `${prefix}/${name}` : name;
}

function readPaxPath(data) {
	const text = data.toString("utf8");
	let path;
	let offset = 0;
	while (offset < text.length) {
		const space = text.indexOf(" ", offset);
		if (space === -1) break;
		const length = Number.parseInt(text.slice(offset, space), 10);
		if (!Number.isFinite(length) || length <= 0) break;
		const record = text.slice(space + 1, offset + length);
		const separator = record.indexOf("=");
		if (separator > 0 && record.startsWith("path=")) path = record.slice(separator + 1).replace(/\n$/, "");
		offset += length;
	}
	return path;
}

function scanTarball(buffer, onEntry) {
	let offset = 0;
	let paxPath;
	let longName;
	while (offset + BLOCK <= buffer.length) {
		const header = buffer.subarray(offset, offset + BLOCK);
		if (!header.some((byte) => byte !== 0)) break;
		const size = readNumber(header.subarray(124, 136));
		const type = header[156] === 0 ? FILE_TYPE : String.fromCharCode(header[156]);
		const dataStart = offset + BLOCK;
		const dataEnd = dataStart + size;
		if (dataEnd > buffer.length) throw new Error(`tarball 被截断：${readName(header)} 声明 ${size} 字节`);
		if (type === "x") paxPath = readPaxPath(buffer.subarray(dataStart, dataEnd));
		else if (type === "L") longName = readCString(buffer.subarray(dataStart, dataEnd));
		else {
			onEntry({
				name: paxPath ?? longName ?? readName(header),
				type,
				mode: readNumber(header.subarray(100, 108)) & 0o7777,
				size,
				headerOffset: offset,
				dataStart,
				dataEnd,
				magic: buffer.subarray(dataStart, Math.min(dataEnd, dataStart + 8)),
			});
			paxPath = undefined;
			longName = undefined;
		}
		offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
	}
}

const ELF = [0x7f, 0x45, 0x4c, 0x46];
const MACH_O = [
	[0xfe, 0xed, 0xfa, 0xce],
	[0xce, 0xfa, 0xed, 0xfe],
	[0xfe, 0xed, 0xfa, 0xcf],
	[0xcf, 0xfa, 0xed, 0xfe],
	[0xca, 0xfe, 0xba, 0xbe],
];
const SHEBANG = [0x23, 0x21];

const startsWith = (magic, bytes) => bytes.every((byte, index) => magic[index] === byte);

function isPosixExecutable(magic) {
	if (startsWith(magic, SHEBANG) || startsWith(magic, ELF)) return true;
	return MACH_O.some((bytes) => startsWith(magic, bytes));
}

function executableEntryMode({ name, magic }) {
	return name.startsWith(BIN_ROOT) && isPosixExecutable(magic) ? EXECUTABLE_MODE : undefined;
}

/** 包内某条目该写进 tar 头的权限位（0755 / 0644）；与校验用的是同一套「可执行」判定。 */
export function entryModeFor(name, magic) {
	return executableEntryMode({ name, magic }) ?? 0o644;
}

function writeMode(buffer, headerOffset, mode) {
	buffer.write(mode.toString(8).padStart(7, "0"), headerOffset + 100, "latin1");
	buffer[headerOffset + 107] = 0;

	buffer.fill(0x20, headerOffset + 148, headerOffset + 156);
	let sum = 0;
	for (let index = 0; index < BLOCK; index++) sum += buffer[headerOffset + index];
	buffer.write(sum.toString(8).padStart(6, "0"), headerOffset + 148, "latin1");
	buffer[headerOffset + 154] = 0;
	buffer[headerOffset + 155] = 0x20;
}

function formatMode(mode) {
	return `0${mode.toString(8).padStart(3, "0")}`;
}

export function readTarballEntry(tarball, name) {
	const { buffer } = decode(tarball);
	let found;
	scanTarball(buffer, (entry) => {
		if (!found && entry.name === name) found = entry;
	});
	return found ? buffer.subarray(found.dataStart, found.dataEnd) : null;
}

export function normalizeNpmTarball(tarball) {
	const { compressed, buffer } = decode(tarball);
	const patches = [];
	scanTarball(buffer, (entry) => {
		if (entry.type !== FILE_TYPE) return;
		const mode = executableEntryMode(entry);
		if (mode === undefined || mode === entry.mode) return;
		patches.push({ name: entry.name, from: entry.mode, to: mode, headerOffset: entry.headerOffset });
	});
	if (!patches.length) return { buffer: tarball, changes: [] };
	const patched = Buffer.from(buffer);
	for (const patch of patches) writeMode(patched, patch.headerOffset, patch.to);
	return {
		buffer: compressed ? gzipSync(patched) : patched,
		changes: patches.map(({ name, from, to }) => ({ name, from, to })),
	};
}

const PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-~._]*\/)?[a-z0-9-~][a-z0-9-~._]*$/;
const BUILTINS = new Set(builtinModules);

function stripComments(source) {
	return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
}

export function bareRuntimeImports(source) {
	const text = stripComments(source);
	const specs = new Set();
	const take = (spec) => {
		if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("#") || spec.startsWith("node:"))
			return;
		const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
		if (BUILTINS.has(name) || !PACKAGE_NAME.test(name)) return;
		specs.add(name);
	};
	for (const match of text.matchAll(/(?:^|[;}\n])[ \t]*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm))
		take(match[1]);
	for (const match of text.matchAll(/(?:^|[;}\n])[ \t]*import\s*["']([^"']+)["']/gm)) take(match[1]);
	for (const match of text.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g)) take(match[1]);
	return specs;
}

export function undeclaredDistImports(pkg, distFiles) {
	const declared = new Set(
		["dependencies", "optionalDependencies", "peerDependencies"].flatMap((field) => Object.keys(pkg?.[field] ?? {})),
	);
	const missing = new Map();
	for (const [name, source] of distFiles) {
		for (const spec of bareRuntimeImports(source)) {
			if (!declared.has(spec) && !missing.has(spec)) missing.set(spec, name);
		}
	}
	return [...missing].map(([name, sample]) => ({ name, sample }));
}

export function inspectNpmTarball(tarball) {
	const { buffer } = decode(tarball);
	const entries = [];
	scanTarball(buffer, (entry) => entries.push(entry));
	const byName = new Map(entries.map((entry) => [entry.name, entry]));
	const problems = new Set();
	const bins = [];

	const manifest = byName.get("package/package.json");
	if (!manifest) problems.add("包里没有 package/package.json");
	else {
		const pkg = JSON.parse(buffer.subarray(manifest.dataStart, manifest.dataEnd).toString("utf8"));
		const distFiles = [];
		for (const entry of entries) {
			if (entry.type !== FILE_TYPE) continue;
			if (!entry.name.startsWith("package/dist/") || !/\.(?:js|mjs)$/.test(entry.name)) continue;
			distFiles.push([
				entry.name.replace(/^package\//, ""),
				buffer.subarray(entry.dataStart, entry.dataEnd).toString("utf8"),
			]);
		}
		for (const { name, sample } of undeclaredDistImports(pkg, distFiles)) {
			problems.add(`dist 里导入了未声明的运行时依赖 "${name}"（${sample}）：装完启动必然 ERR_MODULE_NOT_FOUND`);
		}
		const declared = typeof pkg.bin === "string" ? { [pkg.name]: pkg.bin } : (pkg.bin ?? {});
		for (const [command, target] of Object.entries(declared)) {
			const path = String(target).replace(/^\.?\//, "");
			const entry = byName.get(`package/${path}`);
			bins.push({ command, path, mode: entry?.mode });
			if (!entry) problems.add(`bin "${command}" 指向的 ${path} 不在包里`);
			else if (!startsWith(entry.magic, SHEBANG))
				problems.add(`bin "${command}" 指向的 ${path} 没有 shebang（装成全局命令后必然执行失败）`);
			else if (entry.mode !== EXECUTABLE_MODE)
				problems.add(`bin "${command}" 指向的 ${path} 权限是 ${formatMode(entry.mode)}，缺可执行位`);
		}
	}

	for (const entry of entries) {
		if (entry.type !== FILE_TYPE || entry.mode === EXECUTABLE_MODE) continue;
		if (executableEntryMode(entry) === undefined) continue;
		problems.add(`${entry.name} 是入口脚本 / 原生可执行文件，权限是 ${formatMode(entry.mode)}（应为 0755）`);
	}

	return { bins, problems: [...problems] };
}

export function describeNpmTarball({ changes = [], inspection }) {
	const lines = changes.map((change) => `  ${change.name} ${formatMode(change.from)} → ${formatMode(change.to)}`);
	for (const bin of inspection.bins) {
		lines.push(`  ${bin.command.padEnd(12)} ${bin.path} ${bin.mode === undefined ? "（缺失）" : formatMode(bin.mode)}`);
	}
	for (const problem of inspection.problems) lines.push(`  ✗ ${problem}`);
	return lines;
}
