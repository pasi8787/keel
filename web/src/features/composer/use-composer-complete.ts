import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { MAX_COMPOSER_COMPLETE_INPUT_LENGTH } from "../../../../shared/composer-complete-settings";
import { requestJson } from "../../api-client";
import type { UiMessage } from "../../types";

const DEBOUNCE_MS = 450;
const DEFAULT_MIN_INPUT_CHARS = 2;

export interface UseComposerCompleteOptions {
	enabled: boolean;
	minChars?: number;
	autoContinue?: boolean;
	connected: boolean;
	text: string;
	taRef: RefObject<HTMLTextAreaElement | null>;
	menuOpen: boolean;
	composing: boolean;
	messages: UiMessage[];
	cwd?: string;
	attachmentNames: string[];
	fallbackModel?: string;
}

function extractMessageText(message: UiMessage): string {
	const raw = (message as { content?: unknown }).content;
	if (typeof raw === "string") return raw.trim();
	if (Array.isArray(raw)) {
		return raw
			.filter((part): part is { type: string; text: string } => part?.type === "text" && typeof part.text === "string")
			.map((part) => part.text)
			.join("\n")
			.trim();
	}
	return "";
}

function collectRecentMessages(messages: UiMessage[]) {
	const collected: Array<{ role: "user" | "assistant"; content: string }> = [];
	for (let i = messages.length - 1; i >= 0 && collected.length < 8; i -= 1) {
		const msg = messages[i];
		if (msg.role !== "user" && msg.role !== "assistant") continue;
		const content = extractMessageText(msg);
		if (!content) continue;
		collected.unshift({ role: msg.role, content: content.slice(0, 1500) });
	}
	return collected;
}

function isCaretAtEnd(ta: HTMLTextAreaElement | null, textLength: number): boolean {
	if (!ta) return false;
	return ta.selectionStart === textLength && ta.selectionEnd === textLength;
}

function takeNextWord(suggestion: string): string {
	if (!suggestion) return "";
	const match = suggestion.match(/^(\s*\S+|\s+)/);
	if (match && match[0].length < suggestion.length && match[0].length <= 16) {
		return match[0];
	}

	const cjk = suggestion.match(/^[\u4e00-\u9fff\u3040-\u30ff]{1,6}[，。！？、；：,.!?;:]?/);
	if (cjk) return cjk[0];
	return suggestion.slice(0, Math.min(8, suggestion.length));
}

export type ComposerCompleteStatus = "idle" | "loading" | "error";

export function useComposerComplete({
	enabled,
	minChars = DEFAULT_MIN_INPUT_CHARS,
	autoContinue = false,
	connected,
	text,
	taRef,
	menuOpen,
	composing,
	messages,
	cwd,
	attachmentNames,
	fallbackModel,
}: UseComposerCompleteOptions) {
	const [ghost, setGhost] = useState("");
	const [status, setStatus] = useState<ComposerCompleteStatus>("idle");
	const [errorMessage, setErrorMessage] = useState("");
	const targetRef = useRef<{ baseLength: number; fullText: string } | null>(null);
	const suppressedTextRef = useRef<string | null>(null);
	const prevTextRef = useRef(text);
	const abortRef = useRef<AbortController | null>(null);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const latestTextRef = useRef(text);
	latestTextRef.current = text;
	const messagesRef = useRef(messages);
	messagesRef.current = messages;

	const cancelPending = useCallback(() => {
		if (timerRef.current !== null) {
			clearTimeout(timerRef.current);
			timerRef.current = null;
		}
		if (errorTimerRef.current !== null) {
			clearTimeout(errorTimerRef.current);
			errorTimerRef.current = null;
		}
		if (abortRef.current) {
			abortRef.current.abort();
			abortRef.current = null;
		}
		setStatus("idle");
	}, []);

	const dismiss = useCallback(() => {
		cancelPending();
		targetRef.current = null;
		setGhost("");
	}, [cancelPending]);

	useEffect(() => {
		const isDeleting = text.length < prevTextRef.current.length;
		prevTextRef.current = text;
		if (text.length > MAX_COMPOSER_COMPLETE_INPUT_LENGTH) {
			dismiss();
			return;
		}
		const effectiveMinChars = Math.max(0, Math.round(minChars));
		const hasEnoughInput = effectiveMinChars === 0 ? text.length > 0 : text.trim().length >= effectiveMinChars;
		if (!enabled || !connected || menuOpen || composing || !hasEnoughInput || isDeleting) {
			if (!hasEnoughInput) suppressedTextRef.current = null;
			dismiss();
			return;
		}
		if (suppressedTextRef.current !== null) {
			if (text === suppressedTextRef.current) {
				cancelPending();
				return;
			}
			suppressedTextRef.current = null;
		}
		if (!isCaretAtEnd(taRef.current, text.length)) {
			dismiss();
			return;
		}

		const target = targetRef.current;
		if (target && text.length >= target.baseLength && target.fullText.startsWith(text)) {
			const remaining = target.fullText.slice(text.length);
			setGhost(remaining);
			if (!remaining) {
				targetRef.current = null;
			}
			return;
		}

		cancelPending();
		targetRef.current = null;
		setGhost("");

		const snapshotText = text;
		timerRef.current = setTimeout(() => {
			timerRef.current = null;
			if (latestTextRef.current !== snapshotText || composing || !isCaretAtEnd(taRef.current, snapshotText.length)) {
				return;
			}
			const controller = new AbortController();
			abortRef.current = controller;
			setStatus("loading");

			const payload = {
				input: snapshotText,
				...(fallbackModel ? { fallbackModel } : {}),
				conversationMessages: collectRecentMessages(messagesRef.current),
				workspaceContext: {
					...(cwd ? { cwd } : {}),
					...(attachmentNames.length ? { attachments: attachmentNames } : {}),
				},
			};

			requestJson<{ text?: string }>("/api/composer/complete", {
				body: payload,
				signal: controller.signal,
			})
				.then((data) => {
					if (controller.signal.aborted) return;
					setStatus("idle");
					setErrorMessage("");
					const suffix = typeof data?.text === "string" ? data.text : "";
					if (!suffix || latestTextRef.current !== snapshotText || !isCaretAtEnd(taRef.current, snapshotText.length)) {
						return;
					}
					targetRef.current = {
						baseLength: snapshotText.length,
						fullText: snapshotText + suffix,
					};
					setGhost(suffix);
				})
				.catch((err) => {
					if (controller.signal.aborted) return;
					setErrorMessage(err instanceof Error ? err.message : "");
					setStatus("error");
					errorTimerRef.current = setTimeout(() => {
						errorTimerRef.current = null;
						setStatus((prev) => (prev === "error" ? "idle" : prev));
					}, 3500);
				});
		}, DEBOUNCE_MS);

		return cancelPending;
	}, [
		enabled,
		minChars,
		connected,
		text,
		menuOpen,
		composing,
		taRef,
		cwd,
		attachmentNames,
		fallbackModel,
		cancelPending,
		dismiss,
	]);

	useEffect(() => cancelPending, [cancelPending]);

	const acceptAll = useCallback((): string | null => {
		if (!ghost) return null;
		const next = text + ghost;
		if (!autoContinue) suppressedTextRef.current = next;
		targetRef.current = null;
		setGhost("");
		return next;
	}, [ghost, text, autoContinue]);

	const acceptWord = useCallback((): string | null => {
		if (!ghost) return null;
		const chunk = takeNextWord(ghost);
		if (!chunk) return null;
		const next = text + chunk;
		const remaining = ghost.slice(chunk.length);
		if (remaining) {
			targetRef.current = { baseLength: next.length, fullText: next + remaining };
			setGhost(remaining);
		} else {
			if (!autoContinue) suppressedTextRef.current = next;
			targetRef.current = null;
			setGhost("");
		}
		return next;
	}, [ghost, text, autoContinue]);

	return {
		ghost,
		status,
		errorMessage,
		acceptAll,
		acceptWord,
		dismiss,
	};
}
