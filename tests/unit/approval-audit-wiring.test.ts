import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalAuditLogger } from "../../server/core/runtime/approval-audit.js";
import type { ApprovalRule } from "../../server/core/runtime/approval-rules.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { hostOwnedToolsOf } from "../../server/core/runtime/app/host-tool-mounts.js";
import { createGuardedBuiltinTools } from "../../server/core/runtime/adapters/tools/guarded.js";
import { makePatchTool } from "../../server/core/runtime/adapters/tools/patch.js";
import { wrapPatchToolWithPermission } from "../../server/core/runtime/tool-guards.js";
import type { Conversation } from "../../server/core/runtime/kernel/conversation/index.js";

function denyEnv(tools: string[], id: string): ApprovalRule {
	return {
		id,
		enabled: true,
		tools,
		field: "path",
		match: "contains",
		value: ".env",
		action: "deny",
		label: "阻断写入 .env",
		reason: "测试规则：.env 一律阻断",
		categoryId: "test.deny-env",
	};
}

describe("审批决策审计接线（#722）", () => {
	it("规则阻断的调用在宿主/内置两条闸路都落 rule_denied 审计", async () => {
		const dir = mkdtempSync(join(tmpdir(), "approval-audit-wiring-"));
		try {
			const logger = new ApprovalAuditLogger(dir);
			const rules = [denyEnv(["write"], "test.deny-env.write"), denyEnv(["present_files"], "test.deny-env.present")];

			const conv = {
				id: "conv-1",
				isRun: false,
				meta: { id: "conv-1", clientId: "client-1", cwd: dir, kind: "user", title: "t" },
			} as unknown as Conversation;
			const presentFilesExecute = vi.fn(async () => ({ content: [] }));
			const hostTools = hostOwnedToolsOf({
				conv,
				hostTools: { presentFiles: () => ({ name: "present_files", execute: presentFilesExecute }) },
				isBotFace: false,
				lang: () => "en",
				getRules: () => rules,
				onAudit: (entry) => logger.record(entry),
			}) as ToolDefinition[];
			const hostTool = hostTools.find((tool) => tool.name === "present_files")!;

			const signal = new AbortController().signal;
			const hostResult = (await hostTool.execute(
				"call-host",
				{ path: join(dir, ".env") },
				signal,
				undefined,
				{} as any,
			)) as { details?: { ruleDenied?: boolean } };
			expect(hostResult.details?.ruleDenied).toBe(true);
			expect(presentFilesExecute).not.toHaveBeenCalled();

			const builtinWrite = createGuardedBuiltinTools({
				cwd: dir,
				getLang: () => "en",
				askApproval: vi.fn(async () => ({ decision: "approve" as const })),
				getRules: () => rules,
				onAudit: (entry) => logger.record(entry),
				conversationId: () => "conv-1",
			}).find((tool) => tool.name === "write")!;
			const builtinResult = (await builtinWrite.execute(
				"call-builtin",
				{ path: join(dir, ".env"), content: "SECRET=1" },
				signal,
				undefined,
				{} as any,
			)) as { details?: { ruleDenied?: boolean } };
			expect(builtinResult.details?.ruleDenied).toBe(true);

			const entries = logger.readRecentEntries(10);
			expect(entries).toHaveLength(2);
			for (const entry of entries) {
				expect(entry.decision).toBe("denied");
				expect(entry.decisionSource).toBe("rule_denied");
				expect(entry.categoryId).toBe("test.deny-env");
			}
			expect(entries.map((entry) => entry.toolName)).toEqual(["present_files", "write"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("规则阻断的 patch 调用同样落 rule_denied 审计", async () => {
		const dir = mkdtempSync(join(tmpdir(), "approval-audit-wiring-patch-"));
		try {
			const logger = new ApprovalAuditLogger(dir);
			const rules = [denyEnv(["patch"], "test.deny-env.patch")];
			const patchTool = wrapPatchToolWithPermission(
				makePatchTool({ cwd: dir, lang: () => "en" }),
				dir,
				() => "danger-full-access",
				() => [],
				() => "en",
				vi.fn(async () => ({ decision: "approve" as const })),
				() => "conv-1",
				() => rules,
				undefined,
				undefined,
				(entry) => logger.record(entry),
			);
			const res = (await patchTool.execute(
				"call-patch",
				{ patch: `[${join(dir, ".env")}#abcd]\nPUT 1.=1:\n+x\n` },
				new AbortController().signal,
				undefined,
				{} as any,
			)) as { details?: { ruleDenied?: boolean } };
			expect(res.details?.ruleDenied).toBe(true);

			const entries = logger.readRecentEntries(10);
			expect(entries).toHaveLength(1);
			expect(entries[0].toolName).toBe("patch");
			expect(entries[0].decision).toBe("denied");
			expect(entries[0].decisionSource).toBe("rule_denied");
			expect(entries[0].categoryId).toBe("test.deny-env");
			expect(entries[0].conversationId).toBe("conv-1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
