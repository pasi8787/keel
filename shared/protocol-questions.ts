export interface UiQuestionOption {
	label: string;
	description?: string;
	preview?: string;
}

export interface UiQuestion {
	id: string;
	question: string;
	header?: string;
	detail?: string;
	options?: UiQuestionOption[];
	multiSelect?: boolean;
}

export interface DeviceTaskInteractionBinding {
	taskId: string;
	attemptId: string;
	roomId: string;
	botId: string;
	deviceId: string;
}
export interface DeviceTaskInteraction extends DeviceTaskInteractionBinding {
	id: string;
	kind: "question" | "approval";
	createdAt: number;
	deadline?: number;
	questions?: UiQuestion[];
	toolName?: string;
	paramsPreview?: string;
	reason?: string;
}
export interface DeviceTaskInteractionAnswer {
	taskId: string;
	attemptId: string;
	interactionId: string;
	answers?: QuestionAnswer[];
	cancelled?: boolean;
	decision?: "approve" | "deny";
}

export interface QuestionAnswer {
	id: string;
	selected: string[];
	custom?: string;
}

export interface UiPendingQuestion {
	owner?: string;
	global?: boolean;
	createdAt?: number;
	id: string;
	questions: UiQuestion[];
	deadline?: number;
	conversationId?: string;
	conversationTitle?: string;
}

export interface UiQueuedQuestion extends UiPendingQuestion {
	owner: string;
	rootConversationId?: string;
	createdAt: number;
	audience?: "user" | "parent";

	cwd?: string;
}

export interface UiActionSuggestion {
	id: string;
	label: string;
	prompt: string;
}

export interface UiApprovalCategory {
	id: string;
	label: string;
	labelEn: string;
}

export interface UiApprovalRule {
	id: string;
	enabled: boolean;
	tools: string[];
	field: "command" | "path" | "params";
	match: "regex" | "glob" | "contains" | "prefix" | "outside_workspace";
	value: string;
	action: "ask" | "deny" | "allow";
	label: string;
	labelEn?: string;
	reason?: string;
	reasonEn?: string;
	categoryId?: string;
	builtin?: boolean;
}

export interface UiApprovalPolicyState {
	conversationId?: string;
	allowAll: boolean;
	categories: UiApprovalCategory[];
}

export interface UiApprovalHit {
	ruleId: string;
	label: string;
	labelEn?: string;
	field: "command" | "path" | "params";
	index: number;
	length: number;
	text: string;
	prefixOnly?: boolean;
}

export interface UiToolApproval {
	owner?: string;
	global?: boolean;
	id: string;
	createdAt?: number;
	toolCallId: string;
	toolName: string;
	params: Record<string, unknown> | unknown;
	reason?: string;
	reasonEn?: string;
	category?: UiApprovalCategory;
	hits?: UiApprovalHit[];
	parentTool?: string;
	conversationId?: string;
	conversationTitle?: string;

	scopeless?: boolean;

	argsEditable?: boolean;
}

export type PlanStepStatus = "pending" | "in_progress" | "done" | "failed";

export interface PlanStep {
	id: string;
	content: string;
	status: PlanStepStatus;
}

export interface PlanState {
	steps: PlanStep[];
	activeStepId?: string | null;

	markdown?: string;
	updatedAt?: number;

	sourceEntryId?: string;
}
