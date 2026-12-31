import { useState } from "react";
import {
	FiAlertCircle,
	FiCheck,
	FiCheckCircle,
	FiChevronDown,
	FiChevronUp,
	FiCircle,
	FiEdit2,
	FiFileText,
	FiLoader,
	FiTrash2,
	FiX,
} from "react-icons/fi";
import { appSend } from "../app-globals";
import { useT } from "../i18n";
import type { PlanState, PlanStep, PlanStepStatus } from "../types";
import { Markdown } from "./Markdown";

interface PlanBoardProps {
	plan: PlanState | null | undefined;
	conversationId?: string;
	readOnly?: boolean;
}

const NEXT_STATUS: Record<PlanStepStatus, PlanStepStatus> = {
	pending: "in_progress",
	in_progress: "done",
	done: "failed",
	failed: "pending",
};

function statusIcon(status: PlanStepStatus) {
	switch (status) {
		case "done":
			return <FiCheckCircle />;
		case "in_progress":
			return <FiLoader />;
		case "failed":
			return <FiAlertCircle />;
		default:
			return <FiCircle />;
	}
}

export function PlanBoard({ plan, conversationId, readOnly = false }: PlanBoardProps) {
	const t = useT();
	const [collapsed, setCollapsed] = useState(false);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [editContent, setEditContent] = useState("");

	const steps = plan?.steps ?? [];
	const markdown = plan?.markdown?.trim() ?? "";
	if (steps.length === 0 && !markdown) return null;

	const doneCount = steps.filter((s) => s.status === "done").length;
	const showMarkdownBody = Boolean(markdown) && steps.length === 0;
	const previewStep =
		steps.find((s) => s.id === plan?.activeStepId) ??
		steps.find((s) => s.status === "in_progress") ??
		steps.find((s) => s.status === "pending") ??
		steps[steps.length - 1];
	const markdownPreview = markdown
		.split(/\r?\n/)
		.map((line) => line.replace(/^#{1,6}\s+/, "").trim())
		.find(Boolean);

	const statusLabel = (status: PlanStepStatus) => {
		switch (status) {
			case "done":
				return t("planBoardCompleted");
			case "in_progress":
				return t("planBoardInProgress");
			case "failed":
				return t("planBoardFailed");
			default:
				return t("planBoardPending");
		}
	};

	const startEdit = (step: PlanStep) => {
		if (readOnly) return;
		setEditingId(step.id);
		setEditContent(step.content);
	};

	const cancelEdit = () => {
		setEditingId(null);
		setEditContent("");
	};

	const saveEdit = (stepId: string) => {
		if (readOnly) return;
		const trimmed = editContent.trim();
		if (!trimmed) return;
		appSend({
			type: "plan_step_update",
			stepId,
			patch: { content: trimmed },
			...(conversationId ? { conversationId } : {}),
		});
		setEditingId(null);
	};

	const handleCycleStatus = (stepId: string) => {
		if (readOnly) return;
		const target = steps.find((s) => s.id === stepId);
		if (!target) return;
		appSend({
			type: "plan_step_update",
			stepId,
			patch: { status: NEXT_STATUS[target.status] },
			...(conversationId ? { conversationId } : {}),
		});
	};

	const handleClearPlan = (e: { stopPropagation: () => void }) => {
		e.stopPropagation();
		if (readOnly) return;
		setEditingId(null);
		appSend({
			type: "plan_update",
			steps: [],
			activeStepId: null,
			markdown: null,
			...(conversationId ? { conversationId } : {}),
		});
	};

	return (
		<div className={`plan-board${collapsed ? " plan-board-collapsed" : ""}`}>
			{collapsed ? (
				<div className="plan-board-mini" onClick={() => setCollapsed(false)}>
					{previewStep ? (
						<>
							<span className={`plan-board-mini-status status-${previewStep.status}`}>
								{statusIcon(previewStep.status)}
							</span>
							<span className="plan-board-mini-text" title={previewStep.content}>
								{previewStep.content}
							</span>
							<span className="plan-board-mini-count">
								{doneCount}/{steps.length}
							</span>
						</>
					) : (
						<>
							<span className="plan-board-mini-status">
								<FiFileText />
							</span>
							<span className="plan-board-mini-text" title={markdownPreview ?? ""}>
								{markdownPreview ?? ""}
							</span>
						</>
					)}
					<button
						type="button"
						className="plan-board-iconbtn plan-board-mini-expand"
						title={t("expandSection")}
						aria-label={t("expandSection")}
					>
						<FiChevronDown size={13} />
					</button>
					{!readOnly && (
						<button
							type="button"
							className="plan-board-iconbtn plan-board-close-btn"
							title={t("planBoardClear")}
							aria-label={t("planBoardClear")}
							onClick={handleClearPlan}
						>
							<FiX size={13} />
						</button>
					)}
				</div>
			) : (
				<>
					{steps.length === 0 && (
						<div className="plan-board-fab-group">
							<button
								type="button"
								className="plan-board-iconbtn plan-board-collapse-fab"
								title={t("collapseSection")}
								aria-label={t("collapseSection")}
								onClick={() => setCollapsed(true)}
							>
								<FiChevronUp size={13} />
							</button>
							{!readOnly && (
								<button
									type="button"
									className="plan-board-iconbtn plan-board-collapse-fab"
									title={t("planBoardClear")}
									aria-label={t("planBoardClear")}
									onClick={handleClearPlan}
								>
									<FiX size={13} />
								</button>
							)}
						</div>
					)}

					{showMarkdownBody && (
						<div className="plan-board-markdown">
							<Markdown text={markdown} />
						</div>
					)}

					{steps.length > 0 && (
						<div className="plan-board-steps">
							{steps.map((step, idx) => {
								const isCurrent = step.id === plan?.activeStepId || step.status === "in_progress";
								if (editingId === step.id) {
									return (
										<div key={step.id || idx} className="plan-board-edit">
											<input
												type="text"
												className="plan-board-edit-input"
												value={editContent}
												onChange={(e) => setEditContent(e.target.value)}
												placeholder={t("planBoardStepTitlePlaceholder")}
												autoFocus
												onKeyDown={(e) => {
													if (e.key === "Enter" && !e.shiftKey) {
														e.preventDefault();
														saveEdit(step.id);
													} else if (e.key === "Escape") {
														cancelEdit();
													}
												}}
											/>
											<button
												type="button"
												className="plan-board-iconbtn"
												title={t("confirm")}
												onClick={() => saveEdit(step.id)}
											>
												<FiCheck size={13} />
											</button>
											<button type="button" className="plan-board-iconbtn" title={t("cancel")} onClick={cancelEdit}>
												<FiX size={13} />
											</button>
											{idx === 0 && (
												<>
													<button
														type="button"
														className="plan-board-iconbtn plan-board-collapse-inline"
														title={t("collapseSection")}
														aria-label={t("collapseSection")}
														onClick={() => setCollapsed(true)}
													>
														<FiChevronUp size={13} />
													</button>
													{!readOnly && (
														<button
															type="button"
															className="plan-board-iconbtn plan-board-close-inline"
															title={t("planBoardClear")}
															aria-label={t("planBoardClear")}
															onClick={handleClearPlan}
														>
															<FiX size={13} />
														</button>
													)}
												</>
											)}
										</div>
									);
								}

								return (
									<div
										key={step.id || idx}
										className={`plan-board-row${isCurrent ? " active" : ""}${step.status === "done" ? " done" : ""}`}
									>
										<button
											type="button"
											className={`plan-board-status status-${step.status}`}
											title={
												readOnly
													? statusLabel(step.status)
													: `${statusLabel(step.status)} · ${t("planBoardToggleStatusTip")}`
											}
											aria-label={statusLabel(step.status)}
											disabled={readOnly}
											onClick={() => handleCycleStatus(step.id)}
										>
											{statusIcon(step.status)}
										</button>

										<div className="plan-board-row-body" title={step.content} onDoubleClick={() => startEdit(step)}>
											<span className="plan-board-row-idx">{idx + 1}.</span>
											<span className="plan-board-row-text">{step.content}</span>
										</div>

										{!readOnly && (
											<div className="plan-board-row-actions">
												<button
													type="button"
													className="plan-board-iconbtn"
													title={t("planBoardEditStep")}
													onClick={() => startEdit(step)}
												>
													<FiEdit2 size={12} />
												</button>
												<button
													type="button"
													className="plan-board-iconbtn"
													title={t("planBoardDeleteStep")}
													onClick={() =>
														appSend({
															type: "plan_step_delete",
															stepId: step.id,
															...(conversationId ? { conversationId } : {}),
														})
													}
												>
													<FiTrash2 size={12} />
												</button>
											</div>
										)}
										{idx === 0 && (
											<>
												<button
													type="button"
													className="plan-board-iconbtn plan-board-collapse-inline"
													title={t("collapseSection")}
													aria-label={t("collapseSection")}
													onClick={() => setCollapsed(true)}
												>
													<FiChevronUp size={13} />
												</button>
												{!readOnly && (
													<button
														type="button"
														className="plan-board-iconbtn plan-board-close-inline"
														title={t("planBoardClear")}
														aria-label={t("planBoardClear")}
														onClick={handleClearPlan}
													>
														<FiX size={13} />
													</button>
												)}
											</>
										)}
									</div>
								);
							})}
						</div>
					)}
				</>
			)}
		</div>
	);
}
