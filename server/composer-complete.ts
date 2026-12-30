import type { Express, Request, Response } from "express";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { modelSessionId } from "./model-session.js";
import {
	MAX_COMPOSER_COMPLETE_INPUT_LENGTH,
	isComposerCompleteModel,
	normalizeComposerCompleteSettings,
	type ComposerCompleteSettings,
} from "./composer-complete-settings.js";

export { MAX_COMPOSER_COMPLETE_INPUT_LENGTH };
export const MAX_COMPOSER_COMPLETE_MESSAGES = 12;
export const MAX_COMPOSER_COMPLETE_CONTEXT_CHARS = 6_000;
export const COMPOSER_COMPLETE_TIMEOUT_MS = 15_000;
export const COMPOSER_COMPLETE_MAX_TOKENS = 1024;

export class ComposerCompleteError extends Error {
	constructor(
		public readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export interface ComposerCompleteMessage {
	role: "user" | "assistant";
	content: string;
}

export interface ComposerCompleteRequest {
	input: string;
	fallbackModel?: string;
	conversationMessages?: ComposerCompleteMessage[];
	workspaceContext?: {
		cwd?: string;
		attachments?: string[];
	};
}

export function parseComposerCompleteRequest(body: unknown): ComposerCompleteRequest {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new ComposerCompleteError(400, "Expected an object");
	}
	const value = body as Record<string, unknown>;
	const allowed = new Set(["input", "fallbackModel", "conversationMessages", "workspaceContext"]);
	if (Object.keys(value).some((key) => !allowed.has(key))) {
		throw new ComposerCompleteError(400, "Unexpected request field");
	}
	if (typeof value.input !== "string" || value.input.length === 0) {
		throw new ComposerCompleteError(400, "input is required");
	}
	if (value.input.length > MAX_COMPOSER_COMPLETE_INPUT_LENGTH) {
		throw new ComposerCompleteError(413, "input is too long");
	}
	const fallbackModel = isComposerCompleteModel(value.fallbackModel) ? value.fallbackModel : undefined;

	let conversationMessages: ComposerCompleteMessage[] | undefined;
	if (value.conversationMessages !== undefined) {
		if (!Array.isArray(value.conversationMessages)) {
			throw new ComposerCompleteError(400, "conversationMessages must be an array");
		}
		conversationMessages = value.conversationMessages
			.slice(-MAX_COMPOSER_COMPLETE_MESSAGES)
			.flatMap((item): ComposerCompleteMessage[] => {
				if (!item || typeof item !== "object" || Array.isArray(item)) return [];
				const row = item as Record<string, unknown>;
				if ((row.role !== "user" && row.role !== "assistant") || typeof row.content !== "string") return [];
				const content = row.content.trim();
				if (!content) return [];
				return [{ role: row.role, content: content.slice(0, 2000) }];
			});
	}

	let workspaceContext: ComposerCompleteRequest["workspaceContext"];
	if (value.workspaceContext !== undefined) {
		if (
			!value.workspaceContext ||
			typeof value.workspaceContext !== "object" ||
			Array.isArray(value.workspaceContext)
		) {
			throw new ComposerCompleteError(400, "workspaceContext must be an object");
		}
		const wc = value.workspaceContext as Record<string, unknown>;
		const cwd = typeof wc.cwd === "string" && wc.cwd.trim() ? wc.cwd.trim().slice(0, 512) : undefined;
		const attachments = Array.isArray(wc.attachments)
			? wc.attachments
					.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
					.slice(0, 12)
					.map((item) => item.trim().slice(0, 256))
			: undefined;
		if (cwd || (attachments && attachments.length > 0)) {
			workspaceContext = { ...(cwd ? { cwd } : {}), ...(attachments?.length ? { attachments } : {}) };
		}
	}

	return {
		input: value.input,
		...(fallbackModel !== undefined ? { fallbackModel } : {}),
		...(conversationMessages ? { conversationMessages } : {}),
		...(workspaceContext ? { workspaceContext } : {}),
	};
}

function trimContextText(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n...[truncated]`;
}

export function buildComposerCompletePromptParts(
	request: ComposerCompleteRequest,
	settings: ComposerCompleteSettings,
): { systemPrompt: string; userPrompt: string } {
	const groundingBlocks: string[] = [];

	if (settings.composerCompleteContextScope !== "off" && request.conversationMessages?.length) {
		let selected = request.conversationMessages;
		if (settings.composerCompleteContextScope === "last_assistant") {
			const lastAssistant = [...selected].reverse().find((m) => m.role === "assistant");
			selected = lastAssistant ? [lastAssistant] : [];
		} else {
			selected = selected.slice(-6);
		}
		if (selected.length > 0) {
			const transcript = selected.map((m) => `${m.role === "user" ? "用户" : "助手"}: ${m.content}`).join("\n\n");
			groundingBlocks.push(`[最近对话上下文]\n${trimContextText(transcript, MAX_COMPOSER_COMPLETE_CONTEXT_CHARS)}`);
		}
	}

	if (settings.composerCompleteWorkspaceContext && request.workspaceContext) {
		const lines: string[] = [];
		if (request.workspaceContext.cwd) lines.push(`工作区目录: ${request.workspaceContext.cwd}`);
		if (request.workspaceContext.attachments?.length) {
			lines.push(`当前附件/引用: ${request.workspaceContext.attachments.join(", ")}`);
		}
		if (lines.length > 0) {
			groundingBlocks.push(`[工作区背景]\n${lines.join("\n")}`);
		}
	}

	if (settings.composerCompleteReference.trim()) {
		groundingBlocks.push(
			`[自定义参考依据]\n${trimContextText(settings.composerCompleteReference.trim(), MAX_COMPOSER_COMPLETE_CONTEXT_CHARS)}`,
		);
	}

	const userSections: string[] = [];
	if (groundingBlocks.length > 0) {
		userSections.push(groundingBlocks.join("\n\n"));
	}
	userSections.push(`[用户当前输入]\n${request.input}`);
	userSections.push(
		request.input.trim().length === 0
			? "用户刚刚输入了空白准备开始提问，请结合上下文与参考依据，直接给出最自然的一句完整提问建议（不要加引号或解释）："
			: "请直接输出紧接在[用户当前输入]末尾的续写文本（不要重复已有文本）：",
	);

	return {
		systemPrompt: settings.composerCompletePrompt,
		userPrompt: userSections.join("\n\n"),
	};
}

export function sanitizeCompletionSuffix(input: string, rawOutput: string): string {
	let text = rawOutput.replace(/\r\n/g, "\n").trimEnd();
	if (!text.trim()) return "";
	if (text.startsWith(input)) {
		text = text.slice(input.length);
	} else {
		text = text.replace(/^\n+/, "");
	}
	if (!text.trim()) return "";
	return text;
}

export interface ComposerCompleteDependencies {
	getSettings: () => Partial<ComposerCompleteSettings>;
	getRuntime: (signal: AbortSignal) => Promise<ModelRuntime>;
	timeoutMs?: number;
}

async function completeInput(
	request: ComposerCompleteRequest,
	settings: ComposerCompleteSettings,
	runtime: ModelRuntime,
	signal: AbortSignal,
): Promise<{ text: string; model: string | null }> {
	if (!settings.composerCompleteEnabled) {
		return { text: "", model: null };
	}
	signal.throwIfAborted();
	const spec = settings.composerCompleteModel ?? request.fallbackModel;
	const slash = spec?.indexOf("/") ?? -1;
	let model = spec && slash > 0 ? runtime.getModel(spec.slice(0, slash), spec.slice(slash + 1)) : undefined;
	if (!model) {
		const available = await runtime.getAvailable(undefined, { signal });
		signal.throwIfAborted();
		if (spec && slash > 0) {
			const targetProvider = spec.slice(0, slash);
			const targetId = spec.slice(slash + 1);
			model = available.find((m) => m.provider === targetProvider && m.id === targetId);
		}
		if (!model && !settings.composerCompleteModel) {
			model = available[0];
		}
	}
	signal.throwIfAborted();
	if (!model) {
		throw new ComposerCompleteError(
			400,
			settings.composerCompleteModel ? `Model not found: ${settings.composerCompleteModel}` : "No available model",
		);
	}

	const { systemPrompt, userPrompt } = buildComposerCompletePromptParts(request, settings);
	const result = await runtime.completeSimple(
		model,
		{
			systemPrompt,
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: userPrompt }],
					timestamp: Date.now(),
				},
			],
		},
		{
			signal,
			maxTokens: COMPOSER_COMPLETE_MAX_TOKENS,
			sessionId: modelSessionId(),
		},
	);
	signal.throwIfAborted();
	if (result.stopReason === "error" || result.stopReason === "aborted") {
		throw new ComposerCompleteError(502, result.errorMessage || "Completion failed");
	}
	const rawText = result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	const text = sanitizeCompletionSuffix(request.input, rawText);
	return { text, model: `${model.provider}/${model.id}` };
}

export function registerComposerCompleteRoutes(app: Express, deps: ComposerCompleteDependencies): void {
	app.post("/api/composer/complete", async (req: Request, res: Response) => {
		let request: ComposerCompleteRequest;
		try {
			request = parseComposerCompleteRequest(req.body);
		} catch (error) {
			res.status(error instanceof ComposerCompleteError ? error.status : 400).json({ error: (error as Error).message });
			return;
		}

		const controller = new AbortController();
		const onDisconnect = () => {
			if (!res.writableEnded) controller.abort(new ComposerCompleteError(499, "Request cancelled"));
		};
		req.once("aborted", onDisconnect);
		res.once("close", onDisconnect);

		let rejectAbort!: (error: unknown) => void;
		const interrupted = new Promise<never>((_resolve, reject) => {
			rejectAbort = reject;
		});
		const onAbort = () => rejectAbort(controller.signal.reason);
		controller.signal.addEventListener("abort", onAbort, { once: true });

		const timer = setTimeout(
			() => controller.abort(new ComposerCompleteError(504, "Composer completion timed out")),
			deps.timeoutMs ?? COMPOSER_COMPLETE_TIMEOUT_MS,
		);
		timer.unref();

		try {
			const settings = normalizeComposerCompleteSettings(deps.getSettings());
			const run = async () => {
				if (!settings.composerCompleteEnabled) return { text: "", model: null };
				const runtime = await deps.getRuntime(controller.signal);
				return completeInput(request, settings, runtime, controller.signal);
			};
			const result = await Promise.race([run(), interrupted]);
			if (!res.destroyed && !res.writableEnded) {
				res.json(result);
			}
		} catch (error) {
			if (!res.destroyed && !res.writableEnded) {
				const message = error instanceof Error ? error.message : "Composer completion failed";
				if (!(error instanceof ComposerCompleteError && error.status === 499)) {
					console.warn("[composer-complete] failed:", message);
				}
				res.status(error instanceof ComposerCompleteError ? error.status : 502).json({ error: message });
			}
		} finally {
			clearTimeout(timer);
			req.off("aborted", onDisconnect);
			res.off("close", onDisconnect);
			controller.signal.removeEventListener("abort", onAbort);
		}
	});
}
