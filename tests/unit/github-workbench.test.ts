import { describe, expect, it } from "vitest";
import { validateRepo } from "../../plugins/github-workbench/index.mjs";

describe("github-workbench 服务端校验", () => {
	it("validateRepo 只接受 owner/repo", () => {
		expect(validateRepo("o/r")).toBe("o/r");
		expect(validateRepo("owner-1/repo.js")).toBe("owner-1/repo.js");
		expect(() => validateRepo("nope")).toThrow();
		expect(() => validateRepo("../x")).toThrow();
		expect(() => validateRepo("o/..")).toThrow();
		expect(() => validateRepo(`${"a".repeat(200)}/b`)).toThrow();
	});
});
