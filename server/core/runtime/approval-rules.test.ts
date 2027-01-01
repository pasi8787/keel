import { describe, expect, it } from "vitest";
import { DEFAULT_APPROVAL_RULES } from "../../../shared/approval-default-rules.js";
import { evaluateApprovalRules } from "./approval-rules.js";
import { findDangerousBashSegments } from "../../../shared/bash-danger-segments.js";

describe("approval-rules · Bash rm -rf 命中范围与前缀区分 (#1292)", () => {
	it("复合命令 rm -rf /tmp/uxtest3 && echo done 只覆盖目标，不吞入后续命令", () => {
		const command = "rm -rf /tmp/uxtest3 && echo done";
		const res = evaluateApprovalRules(DEFAULT_APPROVAL_RULES, "bash", { command }, "");
		expect(res.action).toBe("ask");
		expect(res.hits).toHaveLength(1);
		expect(res.hits?.[0]).toMatchObject({
			ruleId: "builtin.bash.rm-rf",
			index: 0,
			length: 19,
			text: "rm -rf /tmp/uxtest3",
		});
		expect(res.hits?.[0]?.prefixOnly).toBeUndefined();
		expect(command.slice(res.hits![0].index, res.hits![0].index + res.hits![0].length)).toBe(res.hits![0].text);

		const segments = findDangerousBashSegments(command, res.hits);
		expect(segments).toEqual([{ start: 0, end: 19, label: res.hits![0].label }]);
	});

	it("真正以根目录为目标时仍显示 rm -rf / 并保留审批", () => {
		const command = "rm -rf /";
		const res = evaluateApprovalRules(DEFAULT_APPROVAL_RULES, "bash", { command }, "");
		expect(res.action).toBe("ask");
		expect(res.hits).toHaveLength(1);
		expect(res.hits?.[0]).toMatchObject({
			ruleId: "builtin.bash.rm-rf",
			index: 0,
			length: 8,
			text: "rm -rf /",
		});
	});

	it("覆盖相对路径、带空格的引号路径、多个目标与多条删除命令，原文切片与高亮一致", () => {
		const cases = [
			{
				command: "rm -rf ./data",
				expected: ["rm -rf ./data"],
			},
			{
				command: "rm -rf ../parent/dir && pwd",
				expected: ["rm -rf ../parent/dir"],
			},
			{
				command: 'rm -rf "/tmp/my dir" && echo ok',
				expected: ['rm -rf "/tmp/my dir"'],
			},
			{
				command: "rm -rf '/tmp/other dir' ; true",
				expected: ["rm -rf '/tmp/other dir'"],
			},
			{
				command: "rm -rf /tmp/a /tmp/b && ls",
				expected: ["rm -rf /tmp/a /tmp/b"],
			},
			{
				command: "rm -rf /tmp/a && rm -rf /tmp/b",
				expected: ["rm -rf /tmp/a", "rm -rf /tmp/b"],
			},
		];

		for (const { command, expected } of cases) {
			const res = evaluateApprovalRules(DEFAULT_APPROVAL_RULES, "bash", { command }, "");
			expect(res.action, command).toBe("ask");
			expect(
				res.hits?.map((h) => h.text),
				command,
			).toEqual(expected);
			for (const hit of res.hits ?? []) {
				expect(command.slice(hit.index, hit.index + hit.length), command).toBe(hit.text);
			}
			const segs = findDangerousBashSegments(command, res.hits);
			expect(
				segs.map((s) => command.slice(s.start, s.end)),
				command,
			).toEqual(expected);
			const fallbackSegs = findDangerousBashSegments(command);
			expect(
				fallbackSegs.map((s) => command.slice(s.start, s.end)),
				command,
			).toEqual(expected);
		}
	});

	it("无法可靠确定目标（未闭合引号 / 命令替换）时明确标注仅命中前缀", () => {
		for (const command of ['rm -rf "/tmp/unclosed', "rm -rf /tmp/$(whoami)"]) {
			const res = evaluateApprovalRules(DEFAULT_APPROVAL_RULES, "bash", { command }, "");
			expect(res.action, command).toBe("ask");
			expect(res.hits).toHaveLength(1);
			expect(res.hits?.[0]?.prefixOnly, command).toBe(true);
			expect(res.hits?.[0]?.label, command).toContain("仅命中前缀");
			expect(res.hits?.[0]?.labelEn, command).toContain("prefix only");
			expect(res.reason, command).toContain("仅命中前缀");
			expect(res.reasonEn, command).toContain("prefix match only");
		}
	});
});
