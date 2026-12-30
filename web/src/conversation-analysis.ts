import type { UiMessage, UiMessageUsage } from "./types";

export interface AnalysisTokens {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export type AnalysisStepKind = "prompt" | "model" | "tool";

export interface AnalysisStep {
	id: string;
	kind: AnalysisStepKind;
	name: string;
	start: number;
	end: number;
	durationMs: number;
	estimated: boolean;
	isError: boolean;
	cost: number;
	tokens: AnalysisTokens | null;
	model: string;
	turn: number;
}

export interface AnalysisTurn {
	index: number;
	startedAt: number;
	endedAt: number;
	durationMs: number;
	steps: AnalysisStep[];
	prompt: string;
	cost: number;
	modelMs: number;
	toolMs: number;
	idleMs: number;
	outputTokens: number;
	promptTokens: number;
	contextTokens: number | null;
	speed: number | null;
	cacheHitRate: number | null;
	ttftMs: number | null;
	ttftEstimated: boolean;
	toolCount: number;
	errorCount: number;
}

export interface AnalysisToolStat {
	name: string;
	count: number;
	totalMs: number;
	avgMs: number;
	maxMs: number;
	errorCount: number;
	share: number;
}

export interface AnalysisTotals {
	startedAt: number | null;
	endedAt: number | null;
	totalMs: number;
	activeMs: number;
	modelMs: number;
	toolMs: number;
	idleMs: number;
	cost: number;
	tokens: AnalysisTokens;
	contextTokens: number | null;
	cacheHitRate: number | null;
	speed: number | null;
	medianTtftMs: number | null;
	stepCount: number;
	toolCount: number;
	errorCount: number;
	modelCount: number;
	promptCount: number;
}

export interface ConversationAnalysis {
	turns: AnalysisTurn[];
	steps: AnalysisStep[];
	toolStats: AnalysisToolStat[];
	nestedToolStats: AnalysisToolStat[];
	slowest: AnalysisStep[];
	totals: AnalysisTotals;
	cumulativeCost: number[];
	complete: boolean;
}

const PROMPT_PREVIEW_MAX = 80;

function emptyTokens(): AnalysisTokens {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function finiteNonNegative(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function tokensOf(usage: UiMessageUsage | undefined): AnalysisTokens | null {
	if (!usage) return null;
	const tokens: AnalysisTokens = {
		input: finiteNonNegative(usage.input),
		output: finiteNonNegative(usage.output),
		cacheRead: finiteNonNegative(usage.cacheRead),
		cacheWrite: finiteNonNegative(usage.cacheWrite),
	};
	if (tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite === 0) return null;
	return tokens;
}

function addTokens(target: AnalysisTokens, source: AnalysisTokens | null): void {
	if (!source) return;
	target.input += source.input;
	target.output += source.output;
	target.cacheRead += source.cacheRead;
	target.cacheWrite += source.cacheWrite;
}

/** 提示词大小（该步真正喂进模型的输入，含缓存读写）。 */
export function promptTokensOf(tokens: AnalysisTokens | null): number {
	if (!tokens) return 0;
	return tokens.input + tokens.cacheRead + tokens.cacheWrite;
}

export function cacheHitRateOf(tokens: AnalysisTokens | null): number | null {
	const total = promptTokensOf(tokens);
	if (total <= 0 || !tokens) return null;
	return Math.min(1, tokens.cacheRead / total);
}

function textOf(content: UiMessage["content"] | undefined): string {
	if (!Array.isArray(content)) return "";
	for (const block of content) {
		if (block.type === "text" && typeof (block as { text?: unknown }).text === "string") {
			return (block as { text: string }).text;
		}
	}
	return "";
}

function previewText(raw: string): string {
	const text = raw.replace(/\s+/g, " ").trim();
	if (text.length <= PROMPT_PREVIEW_MAX) return text;
	return `${text.slice(0, PROMPT_PREVIEW_MAX - 1)}…`;
}

export function median(values: readonly number[]): number | null {
	const list = values.filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
	if (list.length === 0) return null;
	const mid = Math.floor(list.length / 2);
	if (list.length % 2 === 1) return list[mid] ?? null;
	return ((list[mid - 1] ?? 0) + (list[mid] ?? 0)) / 2;
}

interface RawStep {
	message: UiMessage;
	kind: AnalysisStepKind;
	start: number;
	durationMs: number | null;
}

function rawStepsOf(messages: readonly UiMessage[]): RawStep[] {
	const out: RawStep[] = [];
	let cursor = 0;
	for (const message of messages) {
		const stamp =
			typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : null;
		if (message.role === "user") {
			const start = stamp ?? cursor;
			cursor = Math.max(cursor, start);
			out.push({ message, kind: "prompt", start, durationMs: 0 });
			continue;
		}
		if (message.role === "assistant") {
			const start = stamp ?? cursor;
			const duration =
				typeof message.durationMs === "number" && Number.isFinite(message.durationMs) && message.durationMs >= 0
					? Math.round(message.durationMs)
					: null;
			cursor = Math.max(cursor, start + (duration ?? 0));
			out.push({ message, kind: "model", start, durationMs: duration });
			continue;
		}
		if (message.role === "toolResult") {
			const duration =
				typeof message.durationMs === "number" && Number.isFinite(message.durationMs) && message.durationMs >= 0
					? Math.round(message.durationMs)
					: null;
			const end = stamp ?? cursor;
			const start = Math.max(0, end - (duration ?? 0));
			cursor = Math.max(cursor, end);
			out.push({ message, kind: "tool", start, durationMs: duration });
			continue;
		}
	}
	return out;
}

function stepOf(raw: RawStep, index: number, turn: number, nextStart: number | null): AnalysisStep {
	const { message, kind, start } = raw;
	let durationMs = raw.durationMs;
	let estimated = false;
	if (durationMs === null) {
		if (kind === "model" && nextStart !== null && nextStart > start) {
			durationMs = Math.round(nextStart - start);
			estimated = true;
		} else {
			durationMs = 0;
			estimated = kind !== "prompt";
		}
	}
	const name = kind === "tool" ? (message.toolName ?? "tool") : kind === "model" ? (message.model ?? "") : "prompt";
	const tokens = kind === "model" ? tokensOf(message.usage) : null;
	const cost =
		kind === "model" && typeof message.usageCost === "number" && Number.isFinite(message.usageCost)
			? message.usageCost
			: 0;
	return {
		id: message.id || `${kind}:${index}`,
		kind,
		name,
		start,
		end: start + durationMs,
		durationMs,
		estimated,
		isError: Boolean(message.isError),
		cost,
		tokens,
		model: message.model ?? "",
		turn,
	};
}

function aggregateTools(steps: readonly AnalysisStep[]): AnalysisToolStat[] {
	const rows = new Map<string, AnalysisToolStat>();
	let totalMs = 0;
	for (const step of steps) {
		if (step.kind !== "tool") continue;
		totalMs += step.durationMs;
		let row = rows.get(step.name);
		if (!row) {
			row = { name: step.name, count: 0, totalMs: 0, avgMs: 0, maxMs: 0, errorCount: 0, share: 0 };
			rows.set(step.name, row);
		}
		row.count += 1;
		row.totalMs += step.durationMs;
		row.maxMs = Math.max(row.maxMs, step.durationMs);
		if (step.isError) row.errorCount += 1;
	}
	const list = [...rows.values()];
	for (const row of list) {
		row.avgMs = row.count > 0 ? Math.round(row.totalMs / row.count) : 0;
		row.share = totalMs > 0 ? row.totalMs / totalMs : 0;
	}
	list.sort((a, b) => b.totalMs - a.totalMs || b.count - a.count || a.name.localeCompare(b.name));
	return list;
}

interface NestedCall {
	name?: unknown;
	durationMs?: unknown;
	status?: unknown;
}

function nestedToolSteps(messages: readonly UiMessage[]): AnalysisStep[] {
	const out: AnalysisStep[] = [];
	for (const message of messages) {
		if (message.role !== "toolResult") continue;
		const details = message.details as { calls?: unknown } | undefined;
		const calls = Array.isArray(details?.calls) ? (details?.calls as NestedCall[]) : [];
		const end = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : 0;
		let cursor = end;
		for (const call of calls) {
			const name = typeof call?.name === "string" && call.name ? call.name : "tool";
			const duration =
				typeof call?.durationMs === "number" && Number.isFinite(call.durationMs) && call.durationMs >= 0
					? Math.round(call.durationMs)
					: 0;
			const start = Math.max(0, cursor);
			out.push({
				id: `${message.id}:nested:${out.length}`,
				kind: "tool",
				name,
				start,
				end: start + duration,
				durationMs: duration,
				estimated: false,
				isError: call?.status === "error",
				cost: 0,
				tokens: null,
				model: "",
				turn: -1,
			});
			cursor += duration;
		}
	}
	return out;
}

export function buildConversationAnalysis(
	messages: readonly UiMessage[],
	options: { firstTokenAt?: Readonly<Record<string, number>>; complete?: boolean } = {},
): ConversationAnalysis {
	const firstTokenAt = options.firstTokenAt ?? {};
	const raws = rawStepsOf(messages);
	const steps: AnalysisStep[] = [];
	const turns: AnalysisTurn[] = [];
	let current: AnalysisTurn | null = null;
	let pendingTurnOfNextStep = 0;

	for (let index = 0; index < raws.length; index += 1) {
		const raw = raws[index]!;
		const next = raws[index + 1];
		const nextStart = next ? next.start : null;
		if (raw.kind === "prompt" || current === null) {
			pendingTurnOfNextStep = turns.length + 1;
		}
		const turnIndex = pendingTurnOfNextStep;
		const step = stepOf(raw, index, turnIndex, nextStart);
		steps.push(step);

		if (raw.kind === "prompt" || current === null) {
			current = {
				index: turnIndex,
				startedAt: step.start,
				endedAt: step.end,
				durationMs: 0,
				steps: [],
				prompt: previewText(textOf(raw.message.content)),
				cost: 0,
				modelMs: 0,
				toolMs: 0,
				idleMs: 0,
				outputTokens: 0,
				promptTokens: 0,
				contextTokens: null,
				speed: null,
				cacheHitRate: null,
				ttftMs: null,
				ttftEstimated: false,
				toolCount: 0,
				errorCount: 0,
			};
			turns.push(current);
		}
		current.steps.push(step);
		current.endedAt = Math.max(current.endedAt, step.end);
		current.durationMs = Math.max(0, current.endedAt - current.startedAt);
		if (step.kind === "model") {
			current.cost += step.cost;
			current.modelMs += step.durationMs;
			current.outputTokens += step.tokens?.output ?? 0;
			if (current.contextTokens === null) {
				const promptTokens = promptTokensOf(step.tokens);
				current.contextTokens = promptTokens > 0 ? promptTokens : null;
			}
		} else if (step.kind === "tool") {
			current.toolMs += step.durationMs;
			current.toolCount += 1;
			if (step.isError) current.errorCount += 1;
		}
	}

	for (const turn of turns) {
		turn.idleMs = Math.max(0, turn.durationMs - turn.modelMs - turn.toolMs);
		turn.speed = turn.modelMs > 0 && turn.outputTokens > 0 ? (turn.outputTokens / turn.modelMs) * 1000 : null;
		turn.promptTokens = promptTokensOf(turnTokensOf(turn));
		turn.cacheHitRate = cacheHitRateOf(turnTokensOf(turn));
		const firstModel = turn.steps.find((step) => step.kind === "model");
		if (firstModel) {
			const measured = firstTokenAt[firstModel.id];
			if (typeof measured === "number" && Number.isFinite(measured) && measured >= turn.startedAt) {
				turn.ttftMs = Math.round(measured - turn.startedAt);
				turn.ttftEstimated = false;
			} else if (firstModel.start >= turn.startedAt) {
				turn.ttftMs = Math.round(firstModel.start - turn.startedAt);
				turn.ttftEstimated = true;
			}
		}
	}

	const tokenTotals = emptyTokens();
	const toolStats = aggregateTools(steps);
	const nestedToolStats = aggregateTools(nestedToolSteps(messages));

	const startedAt = steps.length > 0 ? Math.min(...steps.map((step) => step.start)) : null;
	const endedAt = steps.length > 0 ? Math.max(...steps.map((step) => step.end)) : null;
	const totalMs = startedAt !== null && endedAt !== null ? Math.max(0, endedAt - startedAt) : 0;
	const modelMs = steps.filter((s) => s.kind === "model").reduce((sum, s) => sum + s.durationMs, 0);
	const toolMs = steps.filter((s) => s.kind === "tool").reduce((sum, s) => sum + s.durationMs, 0);
	for (const step of steps) addTokens(tokenTotals, step.tokens);

	const cumulativeCost: number[] = [];
	let running = 0;
	for (const turn of turns) {
		running += turn.cost;
		cumulativeCost.push(running);
	}

	const lastContext = [...turns].reverse().find((turn) => turn.contextTokens !== null)?.contextTokens ?? null;
	const slowest = [...steps]
		.filter((step) => step.kind !== "prompt" && step.durationMs > 0)
		.sort((a, b) => b.durationMs - a.durationMs)
		.slice(0, 5);

	const totals: AnalysisTotals = {
		startedAt,
		endedAt,
		totalMs,
		activeMs: modelMs + toolMs,
		modelMs,
		toolMs,
		idleMs: Math.max(0, totalMs - modelMs - toolMs),
		cost: turns.reduce((sum, turn) => sum + turn.cost, 0),
		tokens: tokenTotals,
		contextTokens: lastContext,
		cacheHitRate: cacheHitRateOf(tokenTotals),
		speed: modelMs > 0 && tokenTotals.output > 0 ? (tokenTotals.output / modelMs) * 1000 : null,
		medianTtftMs: median(turns.map((turn) => turn.ttftMs ?? Number.NaN).filter((v) => Number.isFinite(v))),
		stepCount: steps.length,
		toolCount: steps.filter((step) => step.kind === "tool").length,
		errorCount: steps.filter((step) => step.kind === "tool" && step.isError).length,
		modelCount: steps.filter((step) => step.kind === "model").length,
		promptCount: steps.filter((step) => step.kind === "prompt").length,
	};

	return {
		turns,
		steps,
		toolStats,
		nestedToolStats,
		slowest,
		totals,
		cumulativeCost,
		complete: options.complete !== false,
	};
}

function turnTokensOf(turn: AnalysisTurn): AnalysisTokens {
	const tokens = emptyTokens();
	for (const step of turn.steps) addTokens(tokens, step.tokens);
	return tokens;
}
