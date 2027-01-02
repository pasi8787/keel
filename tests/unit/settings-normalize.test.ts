import { describe, expect, it } from "vitest";
import { MAX_ALLOW_ROOTS, normalizeAllowRoots } from "../../server/core/runtime/settings-normalize.js";

describe("normalizeAllowRoots", () => {
	it("keeps absolute paths, trims whitespace and dedupes", () => {
		expect(normalizeAllowRoots(["  /data/scratch  ", "/data/scratch", "/data/other"])).toEqual([
			"/data/scratch",
			"/data/other",
		]);
	});

	it("drops malformed entries without throwing", () => {
		expect(normalizeAllowRoots(["", "   ", "relative/path", 42, null, {}, [], "/data/ok"] as unknown[])).toEqual([
			"/data/ok",
		]);
	});

	it("returns [] for non-array input", () => {
		expect(normalizeAllowRoots(undefined)).toEqual([]);
		expect(normalizeAllowRoots("nope")).toEqual([]);
		expect(normalizeAllowRoots({ a: 1 })).toEqual([]);
		expect(normalizeAllowRoots(7)).toEqual([]);
	});

	it(`caps the list at ${MAX_ALLOW_ROOTS} entries`, () => {
		const many = Array.from({ length: MAX_ALLOW_ROOTS + 10 }, (_, i) => `/data/dir-${i}`);
		const out = normalizeAllowRoots(many);
		expect(out).toHaveLength(MAX_ALLOW_ROOTS);
		expect(out[0]).toBe("/data/dir-0");
		expect(out[MAX_ALLOW_ROOTS - 1]).toBe(`/data/dir-${MAX_ALLOW_ROOTS - 1}`);
	});

	it("does not mutate the input array", () => {
		const input = ["/data/scratch", "/data/scratch"];
		const out = normalizeAllowRoots(input);
		expect(input).toEqual(["/data/scratch", "/data/scratch"]);
		expect(out).not.toBe(input);
	});
});
