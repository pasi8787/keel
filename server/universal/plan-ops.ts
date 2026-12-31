import type { PlanState, PlanStep } from "../../shared/protocol.js";
import type { PlanStore } from "../core/runtime/domains/goals/plan-store.js";

export interface PlanOpsHost {
	activeConversationId(): string | undefined;
	planStore(): PlanStore;
	emitPlanUpdate(conversationId: string, plan: PlanState | null): void;
}

export function hasPlanContent(plan: PlanState): boolean {
	return plan.steps.length > 0 || Boolean(plan.markdown);
}

export function updateUniversalPlan(
	host: PlanOpsHost,
	steps: PlanStep[],
	activeStepId?: string | null,
	conversationId?: string,
	markdown?: string | null,
): void {
	const targetId = conversationId || host.activeConversationId();
	if (!targetId) return;
	const plan = host.planStore().setPlan(targetId, steps, activeStepId, targetId, markdown);
	host.emitPlanUpdate(targetId, hasPlanContent(plan) ? plan : null);
}

export function updateUniversalPlanMarkdown(host: PlanOpsHost, markdown: string | null, conversationId?: string): void {
	const targetId = conversationId || host.activeConversationId();
	if (!targetId) return;
	const plan = host.planStore().setMarkdown(targetId, markdown, targetId);
	host.emitPlanUpdate(targetId, hasPlanContent(plan) ? plan : null);
}

export function updateUniversalPlanStep(
	host: PlanOpsHost,
	stepId: string,
	patch: Partial<PlanStep>,
	conversationId?: string,
): void {
	const targetId = conversationId || host.activeConversationId();
	if (!targetId) return;
	const plan = host.planStore().updateStep(targetId, stepId, patch, targetId);
	if (plan) host.emitPlanUpdate(targetId, plan);
}

export function deleteUniversalPlanStep(host: PlanOpsHost, stepId: string, conversationId?: string): void {
	const targetId = conversationId || host.activeConversationId();
	if (!targetId) return;
	const plan = host.planStore().deleteStep(targetId, stepId, targetId);
	if (plan) host.emitPlanUpdate(targetId, hasPlanContent(plan) ? plan : null);
}

export function addUniversalPlanStep(
	host: PlanOpsHost,
	step: PlanStep,
	afterStepId?: string,
	conversationId?: string,
): void {
	const targetId = conversationId || host.activeConversationId();
	if (!targetId) return;
	const plan = host.planStore().addStep(targetId, step, afterStepId, targetId);
	if (plan) host.emitPlanUpdate(targetId, plan);
}
