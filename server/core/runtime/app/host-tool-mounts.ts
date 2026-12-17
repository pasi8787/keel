import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Conversation } from "../kernel/conversation/index.js";
import type { LspPort } from "../contracts/lsp.js";
import type { HostToolAskApproval, HostToolMountContext, HostToolPorts } from "../contracts/host-tools.js";
import type { PageCallFn } from "../contracts/page.js";
import type { PhoneCallFn } from "../contracts/phone.js";
import type { ApprovalRule } from "../approval-rules.js";
import type { ToolAuditRecordFn } from "../approval-audit.js";
import { withApprovalGate } from "../tool-guards.js";

export interface HostToolMounts {
	conv: Conversation;
	lsp?: LspPort;
	hostTools?: HostToolPorts;

	agentBotTool?: () => unknown;

	isBotFace: boolean;
	lang(): string;

	pageCall?: PageCallFn;

	phoneCall?: PhoneCallFn;

	askApproval?: HostToolAskApproval;
	/** 审批门：工作区根（路径边界单源 `path-boundary`）；缺省空 = 只按对话 cwd 判。 */
	getRoots?: () => string[];
	/** 审批门：审批规则（含内置规则；空数组 = 审批全局关闭）。 */
	getRules?: () => ApprovalRule[];
	/** 审批门：只参与规则求值的额外根（用户自存 allowRoots）；不构成工具层边界。 */
	getApprovalExtraRoots?: () => string[];
	/** 审批决策审计（#722）：宿主注入的单源写者；缺省 = 不落审计。 */
	onAudit?: ToolAuditRecordFn;
}

export function hostToolMountContext(input: {
	conv: Conversation;
	lang(): string;
	askApproval?: HostToolAskApproval;
}): HostToolMountContext {
	const { conv } = input;
	return {
		clientId: conv.meta.clientId,
		cwd: conv.meta.cwd,
		conversationId: conv.id,
		...(conv.meta.botId ? { botId: conv.meta.botId } : {}),
		agentProfile: () => conv.meta.agentProfile,

		sessionFile: () => conv.meta.sessionFile,
		lang: input.lang,
		...(input.askApproval ? { askApproval: input.askApproval } : {}),
	};
}

export function hostOwnedToolsOf(mounts: HostToolMounts): unknown[] {
	return hostOwnedToolDefs(mounts).map((tool) =>
		withApprovalGate(tool as ToolDefinition, {
			cwd: () => mounts.conv.meta.cwd,
			getRoots: mounts.getRoots,
			getRules: mounts.getRules,
			getLang: mounts.lang,
			conversationId: () => mounts.conv.id,
			askApproval: mounts.askApproval,
			getApprovalExtraRoots: mounts.getApprovalExtraRoots,
			onAudit: mounts.onAudit,
		}),
	);
}

function hostOwnedToolDefs(mounts: HostToolMounts): unknown[] {
	const { conv } = mounts;
	const tools: unknown[] = [];

	const makeLspTool = mounts.lsp?.tool;
	if (makeLspTool) tools.push(makeLspTool({ cwd: conv.meta.cwd, lang: mounts.lang }));

	const ctx = hostToolMountContext({ conv, lang: mounts.lang, askApproval: mounts.askApproval });

	if (!mounts.isBotFace) {
		const claim = mounts.hostTools?.claimFiles?.({ ...ctx, title: conv.meta.title });
		if (claim) tools.push(claim);
		const canvas = mounts.hostTools?.canvas?.(ctx);
		if (canvas) tools.push(canvas);

		const obsRecall = mounts.hostTools?.obsRecall?.(ctx);
		if (obsRecall) tools.push(obsRecall);

		const memory = mounts.hostTools?.memory?.({
			...ctx,

			...(conv.isRun ? { readOnly: true } : {}),
		});
		if (memory) tools.push(memory);
		const decide = mounts.hostTools?.decide?.(ctx);
		if (decide) tools.push(decide);
	}

	if (conv.meta.kind === "bot" && conv.meta.botId && !conv.meta.clientId.startsWith("device-task-")) {
		const schedule = mounts.hostTools?.schedule?.(ctx);
		if (schedule) tools.push(schedule);
		return tools;
	}

	if (conv.meta.kind !== "user" || mounts.isBotFace) return tools;

	const botTool = mounts.agentBotTool?.();
	if (botTool) tools.push(botTool);

	for (const make of [mounts.hostTools?.schedule, mounts.hostTools?.presentFiles, mounts.hostTools?.skill]) {
		const tool = make?.(ctx);
		if (tool) tools.push(tool);
	}

	for (const make of [
		mounts.hostTools?.worktree,
		mounts.hostTools?.sandbox,
		mounts.hostTools?.mcpManage,
		mounts.hostTools?.enginePlugin,
	]) {
		const tool = make?.(ctx);
		if (tool) tools.push(tool);
	}

	const phoneCall = mounts.phoneCall;
	if (phoneCall) {
		const phone = mounts.hostTools?.phone?.(ctx, phoneCall);
		if (phone) tools.push(phone);
	}

	const pageCall = mounts.pageCall;
	if (pageCall) {
		for (const make of [mounts.hostTools?.browserScript, mounts.hostTools?.browserDesign]) {
			const tool = make?.(ctx, pageCall);
			if (tool) tools.push(tool);
		}
	}

	return tools;
}
