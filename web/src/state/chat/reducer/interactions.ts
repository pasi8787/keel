import { updateApprovalQueue } from "../../../pending-queue";
import type { Action, ChatState } from "../types";
import { updateGlobalPending } from "./helpers";

function withoutId<T extends { id: string }>(items: T[], id: string): T[] {
	const next = items.filter((item) => item.id !== id);
	return next.length === items.length ? items : next;
}

export function reduceInteractions(state: ChatState, action: Action): ChatState | undefined {
	switch (action.type) {
		case "tool_approval": {
			const { resolvedId } = action;
			// resolvedId means the approval is gone for good: owner-stamped relay twins in the
			// global list would otherwise survive and re-open the dialog after close.
			const approvals = resolvedId
				? withoutId(state.approvals, resolvedId)
				: updateApprovalQueue(state.approvals, action.approval);
			const globalApprovals = resolvedId ? withoutId(state.globalApprovals, resolvedId) : state.globalApprovals;
			if (
				approvals === state.approvals &&
				globalApprovals === state.globalApprovals &&
				action.approval === state.approval
			) {
				return state;
			}
			return { ...state, approval: action.approval, approvals, globalApprovals };
		}
		case "widgets":
			return { ...state, widgets: action.widgets };
		case "statuses":
			return { ...state, statuses: action.statuses };
		case "dialog":
			return { ...state, dialog: action.dialog };
		case "tui_overlay":
			return { ...state, tuiOverlay: action.overlay };
		case "global_interactions":
			return { ...state, globalQuestions: action.questions, globalApprovals: action.approvals };
		case "global_question":
			return {
				...state,
				globalQuestions: updateGlobalPending(state.globalQuestions, action.id, action.owner, action.question),
			};
		case "global_approval":
			return {
				...state,
				globalApprovals: updateGlobalPending(state.globalApprovals, action.id, action.owner, action.approval),
			};
		case "question":
			return { ...state, question: action.question };
		case "remote_question":
			return { ...state, remoteQuestion: state.questionQueue === null ? action.question : null };
		case "question_queue":
			return { ...state, questionQueue: action.questions, remoteQuestion: null };
		case "question_queue_answered":
			return {
				...state,
				questionQueue: state.questionQueue?.filter((q) => q.id !== action.id) ?? null,
			};
		default:
			return undefined;
	}
}
