/**
 * 发版用的纯函数：版本号推进、package.json / package-lock.json 的版本行改写、
 * CHANGELOG 的 `## [Unreleased]` 折叠成正式版本小节。
 *
 * 只做字符串进字符串出，好测也好 review——所有 git / npm / 网络动作都在 `scripts/ship-npm.mjs`。
 */

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export class ReleaseVersionError extends Error {}

export function parseSemver(version) {
	const match = SEMVER.exec(String(version ?? "").trim());
	if (!match) throw new ReleaseVersionError(`版本号不是 x.y.z：${version}`);
	return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/**
 * `spec` 可以是 patch / minor / major，也可以直接写 `x.y.z`（或 `vX.Y.Z`）。
 * 结果必须**严格大于**当前版本：发版只会往前走。
 */
export function nextVersion(current, spec) {
	const now = parseSemver(current);
	// 省略 spec（undefined）= patch；显式空串是写错，照常报错
	const value = spec === undefined || spec === null ? "patch" : String(spec);
	const raw = value.trim().replace(/^v/, "");
	let next;
	if (raw === "patch") next = { ...now, patch: now.patch + 1 };
	else if (raw === "minor") next = { major: now.major, minor: now.minor + 1, patch: 0 };
	else if (raw === "major") next = { major: now.major + 1, minor: 0, patch: 0 };
	else {
		next = parseSemver(raw);
	}
	const text = `${next.major}.${next.minor}.${next.patch}`;
	const cmp = text.localeCompare(`${now.major}.${now.minor}.${now.patch}`, undefined, { numeric: true });
	if (cmp <= 0) throw new ReleaseVersionError(`下一个版本 ${text} 必须大于当前版本 ${current}`);
	return text;
}

/** 替换文件里**第一处**匹配的行（只动那一行，别的一个字都不碰）。 */
function replaceFirst(text, pattern, version, label) {
	const match = pattern.exec(text);
	if (!match) throw new ReleaseVersionError(`${label} 里找不到版本行，无法改写`);
	return `${text.slice(0, match.index)}${match[1]}${version}${match[2]}${text.slice(match.index + match[0].length)}`;
}

export function bumpPackageJson(text, version) {
	return replaceFirst(text, /^(\t"version": ")[^"]+(")/m, version, "package.json");
}

/** 锁文件的版本出现在两处：根 `version` 与 `packages[""].version`，两处都要改。 */
export function bumpPackageLock(text, version) {
	const root = replaceFirst(text, /^(\t"version": ")[^"]+(")/m, version, 'package-lock.json 根 "version"');
	return replaceFirst(root, /^(\t\t\t"version": ")[^"]+(")/m, version, 'package-lock.json 的 packages[""]');
}

/** 把 `## [Unreleased]` 里写好的内容折叠成 `## [X.Y.Z] - YYYY-MM-DD`，并在上面留一个空的 Unreleased。 */
export function foldUnreleased(changelog, { version, date, repoSlug }) {
	const lines = changelog.split("\n");
	const start = lines.findIndex((line) => line.startsWith("## [Unreleased]"));
	if (start === -1) throw new ReleaseVersionError("CHANGELOG.md 里找不到 ## [Unreleased] 小节");
	let end = lines.findIndex((line, index) => index > start && line.startsWith("## ["));
	if (end === -1) end = lines.length;

	const body = lines.slice(start + 1, end);
	while (body.length > 0 && body[0].trim() === "") body.shift();
	while (body.length > 0 && body[body.length - 1].trim() === "") body.pop();
	if (body.length === 0) {
		throw new ReleaseVersionError(
			"CHANGELOG.md 的 ## [Unreleased] 是空的：先把这次改了什么写进去（Added / Fixed / Changed / i18n），再发版",
		);
	}

	// 紧跟在本小节后面那一行就是「上一版」的标题（`end` 已经指向它，别从 end+1 开始找）
	const previous = end < lines.length ? lines[end] : undefined;
	const previousVersion = previous ? /^## \[([^\]]+)\]/.exec(previous)?.[1] : undefined;
	const link = previousVersion
		? `[${version}]: https://github.com/${repoSlug}/compare/v${previousVersion}...v${version}`
		: `[${version}]: https://github.com/${repoSlug}/releases/tag/v${version}`;

	const folded = [`## [${version}] - ${date}`, "", ...body, "", link, ""];
	const next = [...lines.slice(0, start), "## [Unreleased]", "", ...folded, ...lines.slice(end)];
	return next.join("\n").replace(/\n{3,}/g, "\n\n");
}
