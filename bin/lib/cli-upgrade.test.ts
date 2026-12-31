import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tar from "tar";
import { afterEach, describe, expect, it } from "vitest";
import { OFFICIAL_REGISTRY, PACKAGE_NAME, runCliUpgrade } from "./cli-upgrade.mjs";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-cli-upgrade-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("runCliUpgrade optimizations", () => {
	it("races mirrors and uses fast-path atomic swap when dependencies are unchanged", async () => {
		const root = makeTempDir();
		const cwd = join(root, "work");
		const prefix = join(root, "prefix");
		const globalRoot = join(prefix, "lib", "node_modules");
		const packageRoot = join(globalRoot, PACKAGE_NAME);
		const binDir = join(root, "bin");
		const npmCli = join(binDir, "node_modules", "npm", "bin", "npm-cli.js");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(join(packageRoot, "node_modules", "dep-a"), { recursive: true });
		mkdirSync(join(npmCli, ".."), { recursive: true });
		writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "user-project" }));
		writeFileSync(npmCli, "// mock npm");
		writeFileSync(join(packageRoot, "node_modules", "dep-a", "index.js"), "export const ok = true;\n");

		const sharedDeps = { express: "^5.2.1" };
		writeFileSync(
			join(packageRoot, "package.json"),
			JSON.stringify({
				name: PACKAGE_NAME,
				version: "0.139.11",
				dependencies: sharedDeps,
				bin: { keel: "bin/keel.mjs" },
			}),
		);

		// Build valid .tgz for 0.139.12
		const packSrc = join(root, "pack-src", "package");
		mkdirSync(packSrc, { recursive: true });
		writeFileSync(
			join(packSrc, "package.json"),
			JSON.stringify({
				name: PACKAGE_NAME,
				version: "0.139.12",
				dependencies: sharedDeps,
				bin: { keel: "bin/keel.mjs" },
			}),
		);
		writeFileSync(join(packSrc, "marker.txt"), "upgraded-marker");
		const tgzPath = join(root, "keel-agent-0.139.12.tgz");
		await tar.c({ gzip: true, file: tgzPath, cwd: join(root, "pack-src") }, ["package"]);
		const tgzBuffer = readFileSync(tgzPath);
		const integrity = `sha512-${createHash("sha512").update(tgzBuffer).digest("base64")}`;

		const fetchImpl = (async (url: string | URL) => {
			const href = String(url);
			if (href === `${OFFICIAL_REGISTRY}${PACKAGE_NAME}/latest`) {
				return new Response(
					JSON.stringify({
						name: PACKAGE_NAME,
						version: "0.139.12",
						dist: {
							tarball: `${OFFICIAL_REGISTRY}${PACKAGE_NAME}/-/${PACKAGE_NAME}-0.139.12.tgz`,
							integrity,
						},
					}),
					{ status: 200 },
				);
			}
			// First source fails; mirror succeeds
			if (href.startsWith("https://registry.npmmirror.com/")) {
				return new Response("mirror down", { status: 502 });
			}
			return new Response(tgzBuffer, {
				status: 200,
				headers: { "content-length": String(tgzBuffer.length) },
			});
		}) as typeof fetch;

		const runProcess = async ({ args }: { args: string[] }) => {
			const joined = args.slice(1).join(" ");
			if (joined === "config get registry") return { code: 0, stdout: "https://registry.npmmirror.com/\n", stderr: "" };
			if (joined === "prefix -g") return { code: 0, stdout: `${prefix}\n`, stderr: "" };
			if (joined === "root -g") return { code: 0, stdout: `${globalRoot}\n`, stderr: "" };
			throw new Error(`Unexpected npm invocation during fast-path: ${joined}`);
		};

		const logs: string[] = [];
		const result = await runCliUpgrade({
			cwd,
			currentVersion: "0.139.11",
			log: (msg: string) => logs.push(msg),
			deps: {
				fetchImpl,
				runProcess,
				allowFastPath: true,
				execPath: join(binDir, "node"),
				exists: (p: string) => existsSync(p),
				selfRoot: packageRoot,
				tmpdir: () => root,
			},
		});

		expect(result.changed).toBe(true);
		expect((result as { fastPath?: boolean }).fastPath).toBe(true);
		expect(result.version).toBe("0.139.12");
		expect(JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version).toBe("0.139.12");
		expect(readFileSync(join(packageRoot, "marker.txt"), "utf8")).toBe("upgraded-marker");
		expect(existsSync(join(packageRoot, "node_modules", "dep-a", "index.js"))).toBe(true);
	});
});
