import { describe, expect, it } from "vitest";
import { buildReference, resolveApiBase } from "../../plugins/github-workbench/client/entry.mjs";

describe("github-workbench 客户端", () => {
	it("resolveApiBase 保留应用根路径", () => {
		expect(resolveApiBase("http://127.0.0.1:3000/plugins/github-workbench/client/entry.mjs")).toBe(
			"http://127.0.0.1:3000/plugins-api/github-workbench",
		);
		expect(resolveApiBase("http://127.0.0.1:3000/keel/plugins/github-workbench/client/entry.mjs")).toBe(
			"http://127.0.0.1:3000/keel/plugins-api/github-workbench",
		);
	});

	it("buildReference 只带类型、编号、仓库与链接", () => {
		const ref = buildReference({ kind: "pr", number: 12, repo: "o/r", url: "https://github.com/o/r/pull/12" });
		expect(ref.name).toBe("PR #12");
		expect(ref.mode).toBe("quote");
		expect(ref.quote.text).toBe("PR #12 · o/r\nhttps://github.com/o/r/pull/12");
	});
});
