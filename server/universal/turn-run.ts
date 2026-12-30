import { randomUUID } from "node:crypto";
import { isDefaultConversationTitle } from "../../shared/session.js";
import type { PlanStep, PromptAttachment, UiMessage } from "../../shared/protocol.js";
import type { ClientStateStore } from "../client-state.js";
import type { PluginRunEvent } from "../plugins.js";
import { createQueuedEntry } from "../queue-utils.js";
import { parseSlash } from "../slash-commands.js";
import type { DiscoveredSkill } from "../skill-discovery.js";
import { startTurnTiming } from "../turn-timing.js";
import { PluginTurnTimer } from "../core/runtime/plugin-run-timing.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { UniversalConversation } from "./universal-types.js";
import type { AgentEventSink, AgentTurnMeta, BaseAgentDriver } from "./driver-base.js";
import {
	planAfterFailedInject,
	planIngest,
	takeQueueAfterInterrupt,
	type ActiveUniversalTurn,
	type TurnOpenPlan,
} from "./turn-plan.js";
import { runSlashTurn, type UniversalSlashHost } from "./turn-slash.js";
import { sendTurnPrompt, type UniversalTurnSendHost } from "./turn-send.js";
import type { TurnSubmitVerdict } from "../core/runtime/contracts/session.js";
import { createUniversalTurnSink, type UniversalTurnSinkHost } from "./turn-sink.js";
import {
	createAttachmentUiMessages,
	formatPromptWithSkills,
	materializeUploads,
	scanAtMentions,
} from "./universal-attachments.js";
import { materializeAttachmentHashes } from "../attachment-hash-materialize.js";

type SinkHost = UniversalTurnSinkHost;
type SendHost = UniversalTurnSendHost;
type SlashHost = UniversalSlashHost;

export interface UniversalTurnRunHost {
	readonly clientId: string;
	readonly disposed: boolean;
	readonly switchingProject: boolean;
	readonly activeTurns: SinkHost["activeTurns"];
	readonly conversations: { has(id: string): boolean };
	readonly acpReplay: { promises: { get(id: string): Promise<unknown> | undefined } };
	readonly conversationAborts: { has(id: string): boolean };
	readonly sessionDrafts: { delete(id: string): boolean };
	readonly dataDir: string;
	readonly store: SinkHost["store"];
	readonly stateStore?: ClientStateStore;
	readonly lang: SinkHost["lang"];
	readonly currentModel: SinkHost["currentModel"];
	readonly engine: SendHost["engine"];
	readonly onRunEvent?: (event: PluginRunEvent) => void;
	readonly slash: { exec: SlashHost["execSlash"] };
	readonly markerSvc: { buildGuidance(): string };
	readonly internalMcpUrl?: SendHost["internalMcpUrl"];
	readonly parallelPeersProvider?: () => SendHost["parallelPeers"] | undefined;
	readonly claimStore?: SendHost["claimStore"];

	prompt(
		text: string,
		attachments?: PromptAttachment[],
		queue?: boolean,
		targetConv?: UniversalConversation,
		rebuiltContext?: string,
	): Promise<void | TurnSubmitVerdict>;
	steerActiveTurn(
		turn: ActiveUniversalTurn,
		text: string,
		attachments?: PromptAttachment[],
		clientId?: string,
	): Promise<boolean>;
	abortConversation(conversationId: string, options?: { preserveQueue?: boolean; silent?: boolean }): Promise<void>;
	flushSnapshot: SinkHost["flushSnapshot"];
	scheduleThrottledSnapshot: SinkHost["scheduleThrottledSnapshot"];
	emitNotice: SinkHost["emitNotice"];
	collectUniversalSkills(cwd: string): Promise<DiscoveredSkill[]>;
	refreshSessions(): void | Promise<void>;
	emitConversations(): void;
	pushProjects(): Promise<unknown>;
	conversationDriver(conv: UniversalConversation): BaseAgentDriver;
	guardSink: SendHost["guardSink"];
	buildInternalMcpTools: SendHost["buildInternalMcpTools"];
	turnContextNoteFor: SendHost["turnContextNoteFor"];
	commitTurnContext: SendHost["commitTurnContext"];
	finalizeTurn: SinkHost["finalizeTurn"];
	emitDelta: SinkHost["emitDelta"];
	scheduleTurnCheckpoint: SinkHost["scheduleTurnCheckpoint"];
	checkpointTurn: SinkHost["checkpointTurn"];
	attachTurnError: SinkHost["attachTurnError"];
	applyContextUsage: SinkHost["applyContextUsage"];
	handleCompactionUpdate: SinkHost["handleCompactionUpdate"];
	handleCompactionSummaryChunk: SinkHost["handleCompactionSummaryChunk"];
	updatePlan: SinkHost["updatePlan"];
	updatePlanMarkdown: SinkHost["updatePlanMarkdown"];
	requestApproval: SinkHost["requestApproval"];
	askUserForConversation: SinkHost["askUserForConversation"];
	acpHost: SinkHost["acpHost"];
	spawnSubagent: SlashHost["spawnSubagent"];
}

export interface ActiveTurnInput {
	turn: ActiveUniversalTurn;
	open: Extract<TurnOpenPlan, { kind: "queue-follow-up" } | { kind: "deliver" } | { kind: "abort-resend" }>;
	text: string;
	attachments?: PromptAttachment[];
	clientId?: string;
	controllerId?: string;
	isSlash: boolean;
}

export async function handleActiveTurnInput(host: UniversalTurnRunHost, input: ActiveTurnInput): Promise<boolean> {
	const { turn, text, attachments } = input;
	const enqueueFollowUp = (): true => {
		const entry = createQueuedEntry(text, { clientId: input.clientId, controllerId: input.controllerId, attachments });
		turn.followUpQueue.push(entry);
		host.emitConversations();
		host.flushSnapshot();
		host.emitNotice(
			"info",
			"已加入排队，将在当前回复生成完成后自动发送",
			"Queued — will send after current response settles",
		);
		return true;
	};
	if (input.open.kind === "queue-follow-up") return enqueueFollowUp();
	if (input.open.kind === "abort-resend") {
		const carry = [...turn.steeringQueue, ...turn.followUpQueue];
		host.emitNotice(
			"info",
			carry.length > 0
				? `正在打断当前任务并发送新消息（已保留 ${carry.length} 条排队消息）`
				: "正在打断当前任务并发送新消息...",
			carry.length > 0
				? `Interrupting current turn to send now (${carry.length} queued message(s) kept)...`
				: "Interrupting current turn and sending new message...",
		);
		await host.abortConversation(turn.conv.id, { preserveQueue: true, silent: true });
		return false;
	}

	let effectivePlan = input.open.delivery;
	let turnStillActive = true;
	if (effectivePlan === "inject") {
		if (await host.steerActiveTurn(turn, text, attachments, input.clientId)) return true;

		turnStillActive = host.activeTurns.get(turn.conv.id) === turn;
		if (turnStillActive) {
			effectivePlan = planAfterFailedInject(turn, input.isSlash);
		}
	}
	if (!turnStillActive) return false;
	if (effectivePlan === "enqueue-follow-up") return enqueueFollowUp();
	if (effectivePlan === "enqueue-steer") {
		const entry = createQueuedEntry(text, { clientId: input.clientId, controllerId: input.controllerId, attachments });
		turn.steeringQueue.push(entry);
		host.emitConversations();
		host.flushSnapshot();
		host.emitNotice(
			"info",
			"已插队，将在当前回复生成完成后优先发送",
			"Steered — will run first once the current response settles",
		);
		return true;
	}
	host.emitNotice(
		"info",
		"正在插队，中断当前生成并提交新问题...",
		"Steering: aborting current turn and submitting prompt...",
	);
	await host.abortConversation(turn.conv.id);
	return false;
}

export interface ContinueTurnInput {
	text: string;
	attachments?: PromptAttachment[];
	queue?: boolean;
	targetConv: UniversalConversation;
	targetCwd: string;
	rebuiltContext: string;
	clientId?: string;
	controllerId?: string;
}

export async function continueUniversalTurn(
	host: UniversalTurnRunHost,
	input: ContinueTurnInput,
): Promise<TurnSubmitVerdict> {
	const { targetConv, targetCwd, text, attachments, queue, rebuiltContext, clientId, controllerId } = input;

	const pendingReplay = host.acpReplay.promises.get(targetConv.id);
	if (pendingReplay) {
		try {
			await pendingReplay;
		} catch {}
		if (host.disposed || host.conversationAborts.has(targetConv.id))
			return { ok: false, error: "本轮已被停止（未起轮）" };
	}

	const slash = parseSlash(text);
	if (slash) {
		const handled = await runSlashTurn(
			{
				lang: host.lang,
				emitNotice: (level, notice, noticeEn) => host.emitNotice(level, notice, noticeEn),
				spawnSubagent: (prompt, type, cwd, templateName, model, parentId, persist) =>
					host.spawnSubagent(prompt, type, cwd, templateName, model, parentId, persist),
				saveConversation: (cwd, conv) => host.store.saveConversation(cwd, conv),
				flushSnapshot: () => host.flushSnapshot(),
				collectSkills: (cwd) => host.collectUniversalSkills(cwd),
				reenterPrompt: async (next, nextAttachments, nextQueue, conv, context) => {
					await host.prompt(next, nextAttachments, nextQueue, conv, context);
				},
				handlesNativeSlash: (name) => host.conversationDriver(targetConv).handlesNativeSlashCommand?.(name) ?? false,
				execSlash: (name, args) => host.slash.exec(name, args),
			},
			{ text, slash, attachments, queue, targetConv, targetCwd, rebuiltContext },
		);
		if (handled) return { ok: true };
	}

	if (
		host.switchingProject ||
		host.disposed ||
		host.conversationAborts.has(targetConv.id) ||
		host.activeTurns.has(targetConv.id)
	)
		return { ok: false, error: "这一轮没有开始（对话正在切换项目 / 已被停止 / 已有轮在跑）" };
	if (typeof host.stateStore?.remember === "function") host.stateStore.remember(host.clientId, targetCwd);
	void host.pushProjects().catch(() => {});
	return await runUniversalTurn(host, {
		targetConv,
		targetCwd,
		text,
		attachments,
		rebuiltContext,
		clientId,
		controllerId,
	});
}

interface RunTurnInput {
	targetConv: UniversalConversation;
	targetCwd: string;
	text: string;
	attachments?: PromptAttachment[];
	rebuiltContext: string;
	clientId?: string;
	controllerId?: string;
}

async function runUniversalTurn(host: UniversalTurnRunHost, input: RunTurnInput): Promise<TurnSubmitVerdict> {
	const { targetConv, targetCwd, text, attachments, rebuiltContext, clientId, controllerId } = input;
	const driver = host.conversationDriver(targetConv);
	const runId = `ur-${randomUUID()}`;
	const turn: ActiveUniversalTurn = {
		conv: targetConv,
		cwd: targetCwd,
		driver,
		streamingMessage: null,
		streamingThinking: "",
		streamingText: "",
		streamingBlockRaw: "",
		markerText: "",
		steeringInFlight: false,
		pendingToolResults: [],
		steeringQueue: [],
		followUpQueue: takeQueueAfterInterrupt(targetConv.id),
		pendingToolCalls: 0,
		runId,
		controllerId: controllerId ?? host.clientId,
		turnTimer: new PluginTurnTimer((event) => host.onRunEvent?.(event), {
			conversationId: targetConv.id,
			clientId: host.clientId,
			sessionId: targetConv.driverSessionId,
		}),
		abortController: new AbortController(),
		manualCompact: /^\/compact(?:\s|$)/i.test(text.trim()),
	};
	host.activeTurns.set(targetConv.id, turn);
	startTurnTiming(targetConv);
	const conv = targetConv;
	const isCurrent = () => host.activeTurns.get(conv.id) === turn && !host.disposed;

	const isReachable = () => !host.disposed && host.conversations.has(conv.id);
	const now = Date.now();

	try {
		const ingested = await ingestUniversalTurn(host, {
			text,
			attachments,
			rebuiltContext,
			clientId,
			turn,
			now,
			isCurrent,
		});
		if (!ingested) return { ok: false, error: "这一轮还没开始就被取消了（对话已切换 / 已被接管）" };
		return await streamAndSendTurn(host, { conv, turn, now, isCurrent, isReachable, ...ingested });
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (!isCurrent()) return { ok: false, error: `本轮被接管或停止（未产出结果）：${message}` };
		host.finalizeTurn(turn);
		host.emitNotice("error", message, message);
		return { ok: false, error: message };
	}
}

interface IngestInput {
	text: string;
	attachments?: PromptAttachment[];
	rebuiltContext: string;

	clientId?: string;
	turn: ActiveUniversalTurn;
	now: number;
	isCurrent(): boolean;
}

interface IngestedTurn {
	finalPrompt: string;
	effectiveAttachments: ReturnType<typeof materializeUploads>;
	effectiveRebuiltContext: string;
}

async function ingestUniversalTurn(host: UniversalTurnRunHost, input: IngestInput): Promise<IngestedTurn | null> {
	const { text, attachments, rebuiltContext, turn, now } = input;
	const conv = turn.conv;
	const driver = turn.driver;
	const availableSkills = await host.collectUniversalSkills(turn.cwd);
	if (!input.isCurrent()) return null;
	const scanResult = scanAtMentions(text, turn.cwd, availableSkills, attachments ?? []);
	const hashResolved = await materializeAttachmentHashes(attachments ?? [], {
		clientId: host.clientId,
		dataDir: host.dataDir,
		maxInlineImageBytes: driver.maxInlineImageBytes,
	});
	if (!input.isCurrent()) return null;
	const effectiveAttachments = materializeUploads([...hashResolved, ...scanResult.detectedAttachments], {
		clientId: host.clientId,
		dataDir: host.dataDir,
		maxInlineImageBytes: driver.maxInlineImageBytes,
	});
	const finalPrompt = formatPromptWithSkills(text, scanResult.detectedSkills);

	const ingest = planIngest({
		text,
		messages: conv.messages,
		isDefaultTitle: isDefaultConversationTitle(conv.title),
		isEphemeral: conv.isEphemeral,
		hasDriverSessionId: Boolean(conv.driverSessionId),
		pendingContextRebuild: conv.pendingContextRebuild,
		rebuiltContext,
		attachmentCount: effectiveAttachments.length,
	});
	if (ingest.title !== null) {
		conv.title = ingest.title;
		if (ingest.saveConversation) {
			await host.store.saveConversation(turn.cwd, conv);
		}
		if (ingest.refreshSessions) void host.refreshSessions();
	}

	const effectiveRebuiltContext = ingest.rebuiltContext;
	if (ingest.clearPendingContextRebuild) conv.pendingContextRebuild = false;

	const userMsg: UiMessage = {
		id: `u-${now}-${randomUUID()}`,
		...(input.clientId ? { clientId: input.clientId } : {}),
		role: "user",
		content: [{ type: "text", text }],
		timestamp: now,
	};
	conv.messages.push(userMsg);

	if (ingest.appendAttachmentCards) {
		for (const card of createAttachmentUiMessages(effectiveAttachments, now)) {
			conv.messages.push(card);
		}
	}

	conv.updatedAt = now;
	if (ingest.saveConversation) {
		await host.store.saveConversation(turn.cwd, conv);
	}

	if (ingest.clearDraft) host.sessionDrafts.delete(conv.id);
	if (ingest.emitConversations) host.emitConversations();

	if (conv.driverSessionId) {
		await driver.resumeSession(conv.driverSessionId);
		if (!input.isCurrent()) return null;
	} else {
		const sid = await driver.createSession();
		if (!input.isCurrent()) return null;
		conv.driverSessionId = sid;
		if (!conv.isEphemeral) {
			await host.store.saveConversation(turn.cwd, conv);
		}
	}

	return { finalPrompt, effectiveAttachments, effectiveRebuiltContext };
}

interface StreamTurnInput extends IngestedTurn {
	conv: UniversalConversation;
	turn: ActiveUniversalTurn;
	now: number;
	isCurrent(): boolean;
	isReachable(): boolean;
}

async function streamAndSendTurn(host: UniversalTurnRunHost, input: StreamTurnInput): Promise<TurnSubmitVerdict> {
	const { conv, turn, now } = input;
	const driver = turn.driver;
	turn.streamingMessage = {
		id: `a-${now}-${randomUUID()}`,
		role: "assistant",
		content: [],
		timestamp: now,
		model: host.currentModel,
	};

	host.flushSnapshot();

	host.onRunEvent?.({
		type: "run_start",
		conversationId: conv.id,
		clientId: host.clientId,
		sessionId: conv.driverSessionId,
		runId: turn.runId,
		at: Date.now(),
	});
	turn.turnTimer.setSessionId(conv.driverSessionId);
	turn.turnTimer.start();

	const sink: AgentEventSink = createUniversalTurnSink(
		{
			currentModel: host.currentModel,
			store: host.store,
			lang: host.lang,
			activeTurns: host.activeTurns,
			acpHost: () => host.acpHost(),
			flushSnapshot: (forceFull) => host.flushSnapshot(forceFull),
			scheduleThrottledSnapshot: (forceFull) => host.scheduleThrottledSnapshot(forceFull),
			emitDelta: (activeTurn, event) => host.emitDelta(activeTurn, event),
			scheduleTurnCheckpoint: (activeTurn) => host.scheduleTurnCheckpoint(activeTurn),
			checkpointTurn: (activeTurn) => host.checkpointTurn(activeTurn),
			finalizeTurn: (activeTurn, meta: AgentTurnMeta | undefined) => host.finalizeTurn(activeTurn, meta),
			attachTurnError: (activeTurn, errText) => host.attachTurnError(activeTurn, errText),
			applyContextUsage: (target, tokens, contextWindow, source) =>
				host.applyContextUsage(target, tokens, contextWindow, source),
			handleCompactionUpdate: (activeTurn, update) => host.handleCompactionUpdate(activeTurn, update),
			handleCompactionSummaryChunk: (activeTurn, chunk) => host.handleCompactionSummaryChunk(activeTurn, chunk),
			updatePlan: (steps: PlanStep[], activeStepId, conversationId) =>
				host.updatePlan(steps, activeStepId, conversationId),
			updatePlanMarkdown: (markdown, conversationId) => host.updatePlanMarkdown(markdown, conversationId),
			emitNotice: (level, notice, noticeEn) => host.emitNotice(level, notice, noticeEn),
			requestApproval: (requestId, toolName, params, targetDriver, opts) =>
				host.requestApproval(requestId, toolName, params, targetDriver, opts),
			askUserForConversation: (conversationId) => host.askUserForConversation(conversationId),
		},
		conv,
		turn,
		{ isReachable: input.isReachable, driver },
	);

	return await sendTurnPrompt(
		{
			clientId: host.clientId,
			isDisposed: () => host.disposed,
			engine: host.engine,
			activeTurns: host.activeTurns,
			guardSink: (targetSink, current, reachable) => host.guardSink(targetSink, current, reachable),
			buildGuidance: () => host.markerSvc.buildGuidance(),
			internalMcpUrl: () => host.internalMcpUrl?.(),
			getSettingsSnapshot: () => host.stateStore?.getSettingsSnapshot(host.clientId),
			getSettings: () => host.stateStore?.getSettings(host.clientId),
			buildInternalMcpTools: (conversationId) => host.buildInternalMcpTools(conversationId),
			parallelPeers: (cwd, conversationId, clientId) =>
				host.parallelPeersProvider?.()?.(cwd, conversationId, clientId) ?? [],
			emitNotice: (level, notice, noticeEn) => host.emitNotice(level, notice, noticeEn),
			turnContextNoteFor: (conversationId, noteText) => host.turnContextNoteFor(conversationId, noteText),
			claimStore: () => host.claimStore?.(),
			commitTurnContext: (conversationId, note) => host.commitTurnContext(conversationId, note),
			finalizeTurn: (activeTurn) => host.finalizeTurn(activeTurn),
		},
		{
			conv,
			turn,
			driver,
			sink,
			isCurrent: input.isCurrent,
			isReachable: input.isReachable,
			finalPrompt: input.finalPrompt,
			effectiveAttachments: input.effectiveAttachments,
			effectiveRebuiltContext: input.effectiveRebuiltContext,
		},
	);
}
