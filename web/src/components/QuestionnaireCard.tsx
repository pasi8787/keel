import { memo, useEffect, useMemo, useState } from "react";
import type { PromptAttachment, QuestionAnswer, UiQuestion, UiQuestionOption } from "../types";
import { useT } from "../i18n";
import { Markdown } from "./Markdown";
import { FiCheck, FiCornerDownRight, FiEdit3, FiMessageSquare, FiRefreshCw, FiX } from "react-icons/fi";
import { appSend } from "../app-globals";
import { appResourceUrl } from "../base-url";

async function materializeReaskAttachments(attachments?: PromptAttachment[]): Promise<PromptAttachment[] | undefined> {
	if (!attachments?.length) return undefined;
	return Promise.all(
		attachments.map(async (att) => {
			const imageUrl = (att as { imageUrl?: string }).imageUrl;
			if (!imageUrl || (att as { imageData?: string }).imageData) return att;
			const response = await fetch(appResourceUrl(imageUrl));
			if (!response.ok) throw new Error(`Image load failed: ${response.status}`);
			const blob = await response.blob();
			const dataUrl = await new Promise<string>((resolve, reject) => {
				const reader = new FileReader();
				reader.onload = () => resolve(String(reader.result));
				reader.onerror = () => reject(reader.error);
				reader.readAsDataURL(blob);
			});
			const { imageUrl: _drop, ...rest } = att as PromptAttachment & { imageUrl?: string };
			return { ...rest, imageData: dataUrl.slice(dataUrl.indexOf(",") + 1), mimeType: blob.type || rest.mimeType };
		}),
	);
}

export interface QuestionnaireCardProps {
	questions: UiQuestion[];
	details?: unknown;
	output?: string;
	isError?: boolean;
	waiting?: boolean;
	toolCallId?: string;
	conversationId?: string;
	reaskUserText?: string;
	reaskAttachments?: PromptAttachment[];
	canReask?: boolean;
}

function extractAnswers(details: unknown, output?: string): Map<string, QuestionAnswer> {
	const map = new Map<string, QuestionAnswer>();
	const rawAnswers = (details as { answers?: unknown })?.answers;
	if (Array.isArray(rawAnswers)) {
		for (const a of rawAnswers) {
			if (a && typeof a.id === "string") {
				map.set(a.id, {
					id: a.id,
					selected: Array.isArray(a.selected) ? a.selected : [],
					custom: typeof a.custom === "string" ? a.custom : undefined,
				});
			}
		}
		if (map.size > 0) return map;
	}

	if (output && !output.includes("User cancelled")) {
		const lines = output.split("\n").filter((l) => l.trim());
		for (const line of lines) {
			const colon = line.indexOf(":");
			if (colon === -1) continue;
			const key = line.slice(0, colon).trim();
			const val = line.slice(colon + 1).trim();
			let selected: string[] = [];
			let custom: string | undefined;

			const wroteMatch = /\s*\(wrote:\s*(.*?)\)$/i.exec(val);
			let selPart = val;
			if (wroteMatch) {
				custom = wroteMatch[1];
				selPart = val.slice(0, wroteMatch.index).trim();
			}

			if (selPart && selPart !== "(no selection)") {
				selected = selPart
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean);
			}

			map.set(key, { id: key, selected, custom });
		}
	}

	return map;
}

function extractRejectReason(output?: string): string | undefined {
	if (!output) return undefined;
	const m = /(?:User note \/ 附言|附言)[：:]\s*([^\n\r]+)/.exec(output);
	return m ? m[1].trim() : undefined;
}

export const QuestionnaireCard = memo(function QuestionnaireCard({
	questions,
	details,
	output,
	isError = false,
	waiting = false,
	toolCallId,
	conversationId,
	reaskUserText,
	reaskAttachments,
	canReask = false,
}: QuestionnaireCardProps) {
	const t = useT();
	const answersMap = useMemo(() => extractAnswers(details, output), [details, output]);
	const rejectReason = useMemo(() => (isError ? extractRejectReason(output) : undefined), [isError, output]);
	const [reaskOpen, setReaskOpen] = useState(false);
	const [reaskDraft, setReaskDraft] = useState("");
	const [reaskSending, setReaskSending] = useState(false);

	useEffect(() => {
		setReaskOpen(false);
		setReaskSending(false);
	}, [details, output, toolCallId]);

	useEffect(() => {
		if (!reaskSending) return;
		const timer = window.setTimeout(() => setReaskSending(false), 5000);
		return () => window.clearTimeout(timer);
	}, [reaskSending]);

	const canReaskNow = Boolean(canReask && !waiting && !reaskSending && toolCallId);
	const effectiveDraft = reaskDraft || (reaskUserText ?? "");
	const submitReask = async () => {
		const text = effectiveDraft.trim();
		if (!text || !toolCallId || reaskSending) return;
		setReaskSending(true);
		try {
			const atts = await materializeReaskAttachments(reaskAttachments);
			const ok = appSend({
				type: "reask_from_tool",
				toolCallId,
				text,
				...(conversationId ? { conversationId } : {}),
				...(atts?.length ? { attachments: atts } : {}),
			});
			if (ok) setReaskOpen(false);
		} finally {
			setReaskSending(false);
		}
	};

	return (
		<div className="qcard-wrap">
			{isError && (
				<div className="qcard-status qcard-status-cancelled">
					<span className="qcard-status-icon">
						<FiX />
					</span>
					<span className="qcard-status-text">{t("questionCardCancelled")}</span>
					{rejectReason && (
						<div className="qcard-reject-reason">
							<FiCornerDownRight className="qcard-note-icon" />
							<span>
								<strong>{t("questionCardRejectReason")}:</strong> {rejectReason}
							</span>
						</div>
					)}
				</div>
			)}

			{waiting && !isError && (
				<div className="qcard-status qcard-status-waiting">
					<span className="cursor" />
					<span className="qcard-status-text">{t("questionCardWaiting")}</span>
				</div>
			)}

			<div className="qcard-items">
				{questions.map((q, idx) => {
					const ans = answersMap.get(q.id);
					const selectedSet = new Set(ans?.selected ?? []);
					const hasAnswer = ans !== undefined;
					const options: UiQuestionOption[] = q.options ?? [];

					return (
						<div className="qcard-item" key={q.id}>
							<div className="qcard-header">
								<span className="qcard-idx">{idx + 1}</span>
								<span className="qcard-title">{`${t("modelQuestion")} ${idx + 1}`}</span>
							</div>

							<div className="qcard-question">
								<Markdown text={q.question} rawHtml />
							</div>

							{options.length > 0 && (
								<div className="qcard-options">
									{options.map((opt) => {
										const isSelected = selectedSet.has(opt.label);

										return (
											<div
												className={`qcard-option${isSelected ? " selected" : ""}${
													hasAnswer && !isSelected ? " dimmed" : ""
												}`}
												key={opt.label}
											>
												<span className="qcard-opt-mark">
													{q.multiSelect ? (
														isSelected ? (
															<FiCheck className="qcard-check-icon" />
														) : (
															"☐"
														)
													) : isSelected ? (
														"●"
													) : (
														"○"
													)}
												</span>
												<div className="qcard-opt-content">
													<div className="qcard-opt-label">
														<Markdown text={opt.label} rawHtml />
													</div>
												</div>
											</div>
										);
									})}
								</div>
							)}

							{hasAnswer && selectedSet.size === 0 && !ans.custom && (
								<div className="qcard-empty-sel">{t("questionCardNoSelection")}</div>
							)}

							{ans?.custom && (
								<div className="qcard-custom-note">
									<FiMessageSquare className="qcard-note-icon" />
									<span className="qcard-custom-label">{t("questionCardUserCustom")}:</span>
									<span className="qcard-custom-text">{ans.custom}</span>
								</div>
							)}
						</div>
					);
				})}
			</div>

			{canReaskNow && (
				<div className="qcard-actions" onClick={(e) => e.stopPropagation()}>
					<button
						type="button"
						className="btn sm qcard-reask-btn"
						title={t("questionCardReaskTip")}
						onClick={() => {
							setReaskDraft(reaskUserText ?? "");
							setReaskOpen((open) => !open);
						}}
					>
						<FiRefreshCw /> {t("reaskDirectly")}
					</button>
				</div>
			)}

			{reaskOpen && canReask && !waiting && (
				<div className="qcard-reask-editor" onClick={(e) => e.stopPropagation()}>
					<textarea
						className="qcard-reask-input"
						value={effectiveDraft}
						autoFocus
						placeholder={t("questionCardReaskPlaceholder")}
						rows={Math.max(2, Math.min(8, reaskDraft.split("\n").length + 1))}
						onChange={(e) => setReaskDraft(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
								e.preventDefault();
								submitReask();
							} else if (e.key === "Escape") {
								setReaskOpen(false);
							}
						}}
					/>
					<div className="qcard-reask-actions">
						<button type="button" className="btn sm" onClick={() => setReaskOpen(false)}>
							{t("cancel")}
						</button>
						<button
							type="button"
							className="btn primary sm"
							disabled={!effectiveDraft.trim() || reaskSending}
							onClick={submitReask}
						>
							<FiEdit3 /> {t("reaskFromHere")}
						</button>
					</div>
				</div>
			)}
		</div>
	);
});
