import { useEffect, useRef, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from "react";
import { appSend } from "../../app-globals";
import { buildBotDraftPrompt, startBotDraftChat } from "../../bot-create";
import { goalMaterialsOf, sendBlockedReason } from "../../composer-gate";
import { groupMessageTargets } from "../../device-group-messages";
import { setGoalCompose, setGoalPlan } from "../../goal-compose";
import {
	groupReferenceDestination,
	serializeGroupMemberReferences,
	type GroupMemberReference,
} from "../../group-member-reference";
import { useT } from "../../i18n";
import { recordModelUsage } from "../../model-usage";
import { pushPromptHistory } from "../../prompt-history";
import { hasActiveQuestionSubmit, submitActiveQuestionFromComposer } from "../../question-composer-bridge";
import { expandTemplateCommand } from "../../template-commands";
import { openSessionTree } from "../session-tree/session-tree-store";
import type { GoalStatus } from "../../types";
import type { ComposerAttachmentItem } from "./ComposerAttachmentChips";

export interface UseComposerSubmitOptions {
	text: string;
	setText: Dispatch<SetStateAction<string>>;
	attachments: ComposerAttachmentItem[];
	connected: boolean;
	sessionReady: boolean;
	isTouch: boolean;
	goalMode: boolean;
	goalRefine: boolean;
	goalPlan: boolean;
	goal?: GoalStatus | null;
	capabilities: { conversationRef?: boolean };
	groupDevices?: readonly GroupMemberReference["member"][];
	groupPlanOnly: boolean;
	onGroupSend?: (
		text: string,
		targets: string[],
		conversationId?: string,
		options?: { planOnly?: boolean },
	) => Promise<boolean>;
	selectedGroupDevices: MutableRefObject<Set<string>>;
	groupReferences: MutableRefObject<GroupMemberReference[]>;
	groupReferenceText: MutableRefObject<string>;
	textMirrorRef: MutableRefObject<string>;
	historyIndexRef: MutableRefObject<number>;
	draftRef: MutableRefObject<string>;
	taRef: RefObject<HTMLTextAreaElement | null>;
	clearDraftAfterConsume: () => void;
	flushComposerDraft: () => void;
	onNotice: (level: "info" | "warning" | "error", text: string) => void;
	onSent: () => void;
	setHelpWidth: Dispatch<SetStateAction<number | undefined>>;
	setShowHelp: Dispatch<SetStateAction<boolean>>;
	copyLastAssistant: () => Promise<void>;
	botDraftMode: boolean;
	setBotDraftMode: Dispatch<SetStateAction<boolean>>;
	activeBotId?: string | null;
	botDraftPrompt?: string;
	botDraftDefaultPrompt?: string;
	cwd: string;
	conversationId?: string;
	switchUnconfirmed?: boolean;
	commandTemplates: Parameters<typeof expandTemplateCommand>[1];
	model?: { provider: string; id: string } | null;
}

export function useComposerSubmit({
	text,
	setText,
	attachments,
	connected,
	sessionReady,
	isTouch,
	goalMode,
	goalRefine,
	goalPlan,
	goal,
	capabilities,
	groupDevices,
	groupPlanOnly,
	onGroupSend,
	selectedGroupDevices,
	groupReferences,
	groupReferenceText,
	textMirrorRef,
	historyIndexRef,
	draftRef,
	taRef,
	clearDraftAfterConsume,
	flushComposerDraft,
	onNotice,
	onSent,
	setHelpWidth,
	setShowHelp,
	copyLastAssistant,
	botDraftMode,
	setBotDraftMode,
	activeBotId,
	botDraftPrompt,
	botDraftDefaultPrompt,
	cwd,
	conversationId,
	switchUnconfirmed,
	commandTemplates,
	model,
}: UseComposerSubmitOptions) {
	const t = useT();
	const groupSending = useRef(false);

	const submittedInRenderRef = useRef(false);
	useEffect(() => {
		submittedInRenderRef.current = false;
	}, [text, attachments]);

	const buildPromptAttachments = () =>
		attachments.map((a) => {
			if (a.mode === "quote") return { path: "", mode: "quote" as const, quote: a.quote };
			if (a.attachmentHash) {
				return {
					path: a.path,
					attachmentHash: a.attachmentHash,
					attachmentUrl: a.attachmentUrl,
					mimeType: a.mimeType,
					name: a.name,
					size: a.size,
				};
			}
			if (a.imageData) {
				return {
					path: "",
					imageData: a.imageData,
					mimeType: a.mimeType,
					name: a.name,
				};
			}
			if (a.fileData) {
				return {
					path: "",
					fileData: a.fileData,
					mimeType: a.mimeType,
					name: a.name,
					size: a.size,
				};
			}
			return {
				path: a.path,
				mode: a.mode,
				...(a.lines ? { lines: a.lines } : {}),
				...(a.mode === "page" || a.mode === "canvas" || a.mode === "terminal" ? { name: a.name } : {}),
				...(a.mode === "terminal" && a.terminalId ? { terminalId: a.terminalId } : {}),
				...(a.mode === "conversation"
					? {
							name: a.name,
							...(a.conversationId ? { conversationId: a.conversationId } : {}),
							...(a.sessionPath ? { sessionPath: a.sessionPath } : {}),
						}
					: {}),
			};
		});

	const goalMaterials = () => {
		const projection = goalMaterialsOf(buildPromptAttachments());
		if (projection.unusable.length > 0) {
			onNotice("warning", t("goalMaterialUnaddressable", { names: projection.unusable.join("、") }));
		}
		return projection;
	};

	const dispatchPrompt = (
		promptText: string,
		rawText: string,
		queue: boolean,
		onAccepted: () => void,
		focusOnAccept: boolean,
		interrupt = false,
	) => {
		if (
			!appSend({
				type: "prompt",
				text: promptText,
				queue,
				...(interrupt && !queue ? { interrupt: true } : {}),
				attachments: buildPromptAttachments(),
				...(conversationId ? { targetConversationId: conversationId } : {}),
			})
		) {
			onNotice("error", t("netDisconnected"));
			return;
		}
		if (rawText || attachments.length > 0) pushPromptHistory(rawText, attachments);
		historyIndexRef.current = -1;
		draftRef.current = "";
		onAccepted();
		onSent();
		if (model) recordModelUsage(`${model.provider}/${model.id}`);
		if (focusOnAccept) taRef.current?.focus();
	};

	const submit = (queue = false, interrupt = false) => {
		if (submittedInRenderRef.current) return;
		if (switchUnconfirmed) {
			onNotice("warning", t("sessionInitializingNotice"));
			return;
		}
		const trimmed = text.trim();
		const hasAttach = attachments.length > 0;

		if (!trimmed && (goalMode || !hasAttach)) return;
		if (!groupDevices && !goalMode && !queue && hasActiveQuestionSubmit()) {
			if (submitActiveQuestionFromComposer()) return;
		}
		if (!connected) {
			onNotice("error", t("netDisconnected"));
			return;
		}
		if (!sessionReady) {
			onNotice("warning", t("sessionInitializingNotice"));
			return;
		}
		if (groupDevices) {
			if (!onGroupSend || groupSending.current) return;
			let destination: string | undefined;
			try {
				destination = groupReferenceDestination(groupReferences.current);
			} catch (error) {
				onNotice("error", (error as Error).message);
				return;
			}
			groupSending.current = true;
			const serialized = serializeGroupMemberReferences(text, groupReferences.current);
			void onGroupSend(
				serialized.text.trim(),
				[
					...new Set([
						...serialized.targets,
						...groupMessageTargets(trimmed, groupDevices).filter((id) => selectedGroupDevices.current.has(id)),
					]),
				],
				destination,
				{ planOnly: groupPlanOnly },
			)
				.then((ok) => {
					if (ok && textMirrorRef.current.trim() === trimmed) {
						setText("");
						selectedGroupDevices.current.clear();
						groupReferences.current = [];
						groupReferenceText.current = "";
						clearDraftAfterConsume();
						onSent();
					}
				})
				.catch((error: unknown) => onNotice("error", String(error)))
				.finally(() => {
					groupSending.current = false;
				});
			return;
		}

		const block = sendBlockedReason({
			attachments,
			conversationRefSupported: Boolean(capabilities.conversationRef),
		});
		if (block) {
			onNotice(block.level, t(block.key));
			return;
		}
		if (goalMode) {
			const prefsLocked = goal?.locked ?? true;
			const prefsRounds = goal?.maxRounds ?? 0;
			const prefsReview = (goal?.reviewModel ?? "").trim() ? (goal?.reviewModel as string) : "";

			const { materials, blobs: materialBlobs } = goalMaterials();
			let ok = false;
			if (goalRefine) {
				ok = appSend({
					type: "start_goal_wizard",
					text: trimmed,
					...(prefsReview ? { wizardModel: prefsReview } : {}),
					maxRounds: prefsRounds,
					locked: prefsLocked,
					...(materials.length > 0 ? { materials } : {}),
					...(materialBlobs.length > 0 ? { materialBlobs } : {}),
				});
			} else {
				ok = appSend({
					type: "set_goal",
					goal: trimmed,
					...(prefsReview ? { reviewModel: prefsReview } : {}),
					maxRounds: prefsRounds,
					locked: prefsLocked,
					...(materials.length > 0 ? { materials } : {}),
					...(materialBlobs.length > 0 ? { materialBlobs } : {}),
				});
			}
			if (goalPlan) {
				appSend({ type: "set_plan_mode", enabled: true });

				setGoalPlan(false);
			}
			if (ok) {
				if (trimmed || attachments.length > 0) pushPromptHistory(trimmed, attachments);
				historyIndexRef.current = -1;
				draftRef.current = "";
				setText("");
				clearDraftAfterConsume();
				setGoalCompose(false);
				onSent();
				taRef.current?.focus();
			} else {
				onNotice("error", t("netDisconnected"));
			}
			return;
		}
		if (trimmed === "/help") {
			submittedInRenderRef.current = true;
			const box = taRef.current?.closest(".inputbox")?.getBoundingClientRect();
			setHelpWidth(box?.width);
			setShowHelp(true);
			setText("");
			clearDraftAfterConsume();
			taRef.current?.focus();
			return;
		}
		if (trimmed === "/copy") {
			submittedInRenderRef.current = true;
			setText("");
			clearDraftAfterConsume();
			taRef.current?.focus();
			void copyLastAssistant();
			return;
		}
		if (trimmed === "/tree") {
			submittedInRenderRef.current = true;
			setText("");
			clearDraftAfterConsume();
			taRef.current?.focus();
			openSessionTree(conversationId);
			return;
		}
		if (botDraftMode) {
			if (!trimmed) return;
			if (activeBotId) {
				submittedInRenderRef.current = true;
				void startBotDraftChat(trimmed, {
					promptTemplate: botDraftPrompt,
					defaultTemplate: botDraftDefaultPrompt,
					cwd,
				}).catch((err: unknown) => {
					onNotice("error", err instanceof Error ? err.message : String(err));
				});
				pushPromptHistory(trimmed, attachments);
				historyIndexRef.current = -1;
				draftRef.current = "";
				setText("");
				clearDraftAfterConsume();
				setBotDraftMode(false);
				onSent();
				taRef.current?.focus();
				return;
			}
			const promptText = buildBotDraftPrompt(botDraftPrompt ?? "", botDraftDefaultPrompt ?? "", trimmed);
			dispatchPrompt(
				promptText,
				trimmed,
				queue,
				() => {
					submittedInRenderRef.current = true;
					setText("");
					clearDraftAfterConsume();
					setBotDraftMode(false);
				},
				true,
				interrupt,
			);
			return;
		}
		dispatchPrompt(
			expandTemplateCommand(trimmed, commandTemplates),
			trimmed,
			queue,
			() => {
				submittedInRenderRef.current = true;
				setText("");
				clearDraftAfterConsume();
			},
			true,
			interrupt,
		);
	};

	const sendPhrase = (phrase: string, queue = false) => {
		if (groupDevices) return;
		const trimmed = phrase.trim();
		if (!trimmed) return;
		if (!connected) {
			onNotice("error", t("netDisconnected"));
			return;
		}
		if (!sessionReady) {
			onNotice("warning", t("sessionInitializingNotice"));
			return;
		}
		dispatchPrompt(trimmed, trimmed, queue, flushComposerDraft, !isTouch);
	};

	return {
		submit,
		sendPhrase,
	};
}
