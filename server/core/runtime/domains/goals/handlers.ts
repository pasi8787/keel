import { CoreEngineNotReadyError } from "../../contracts/core-engine-errors.js";
import type { ClientId } from "../../contracts/ids.js";
import type {
	ChatModePort,
	GoalPrefs,
	GoalPrefsPatch,
	GoalRunPort,
	GoalRunPortFactory,
	GoalStartOptions,
	GoalWizardOptions,
} from "../../contracts/goals.js";
import type { SettingsStorePort } from "../../contracts/settings-store.js";
import type { GoalStatus, PlanState, PlanStep, ServerMessage } from "../../../../../shared/protocol.js";
import type { PlanStore } from "./plan-store.js";

export const DEFAULT_GOAL_PREFS: GoalPrefs = { reviewModel: null, maxRounds: 0, locked: true, execModel: null };

export function clampGoalRounds(value: number): number {
	const rounded = Math.round(value);
	return rounded >= 1 ? Math.min(rounded, 50) : 0;
}

export function mergeGoalPrefs(current: GoalPrefs, patch: GoalPrefsPatch): GoalPrefs {
	return {
		reviewModel: patch.reviewModel === undefined ? current.reviewModel : patch.reviewModel || null,
		maxRounds: typeof patch.maxRounds === "number" ? clampGoalRounds(patch.maxRounds) : current.maxRounds,
		locked: patch.locked === undefined ? current.locked : patch.locked,
		execModel: patch.execModel === undefined ? (current.execModel ?? null) : patch.execModel || null,
	};
}

export function goalStatusOfPrefs(prefs: GoalPrefs): GoalStatus {
	return {
		conversationId: null,
		goal: null,
		reviewModel: prefs.reviewModel,
		maxRounds: prefs.maxRounds,
		locked: prefs.locked,
		execModel: prefs.execModel ?? null,
		phase: "idle",
		reviewing: false,
		round: 0,
		status: "",
		verdict: "pending",
		wizard: { active: false, draft: "", model: null, step: 0, maxSteps: 6, status: "" },
	};
}

export interface GoalHandlersOptions {
	plans?: () => PlanStore | undefined;

	prefs?: () => SettingsStorePort | undefined;
	clientId: ClientId;

	activeConversationId(): string | undefined;

	sessionIdOf?(conversationId: string): string | undefined;
	emit(msg: ServerMessage): void;
	flushSnapshot(): void;

	openConversation?(): string | undefined;
	feed?(promptText: string): Promise<void>;

	goalRun?: GoalRunPortFactory;
	chatMode?: () => ChatModePort | undefined;
}

export interface GoalHandlers {
	setGoal(goal: string, opts?: GoalStartOptions): Promise<void>;
	clearGoal(conversationId?: string): Promise<void>;
	startGoalWizard(text: string, opts?: GoalWizardOptions): Promise<void>;
	setGoalPrefs(opts?: GoalPrefsPatch): Promise<void>;
	updatePlan(
		steps: PlanStep[],
		activeStepId?: string | null,
		conversationId?: string,
		markdown?: string | null,
	): PlanState | null;
	updatePlanStep(stepId: string, patch: Partial<PlanStep>, conversationId?: string): void;
	deletePlanStep(stepId: string, conversationId?: string): void;
	addPlanStep(step: PlanStep, afterStepId?: string, conversationId?: string): void;
	planCleanHandoff(steps: PlanStep[], promptText: string): Promise<void>;
	setPlanMode(enabled: boolean, conversationId?: string): Promise<void>;
	setDelegateMode(enabled: boolean, conversationId?: string): Promise<void>;
}

export function createGoalHandlers(options: GoalHandlersOptions): GoalHandlers {
	const planStore = (): PlanStore => {
		const store = options.plans?.();
		if (!store) throw new CoreEngineNotReadyError("plans");
		return store;
	};
	const prefsStore = (): SettingsStorePort => {
		const store = options.prefs?.();
		if (!store) throw new CoreEngineNotReadyError("goalPrefs");
		return store;
	};

	let runPort: GoalRunPort | undefined;
	const enableRun = (what: string): GoalRunPort => {
		const factory = options.goalRun;
		if (!factory) throw new CoreEngineNotReadyError(what);
		runPort ??= factory({
			setPlan: (conversationId, steps) => {
				const plans = options.plans?.();
				if (!plans) return;
				publishPlan(
					conversationId,
					plans.setPlan(conversationId, steps, undefined, options.sessionIdOf?.(conversationId)),
				);
			},
		});
		if (!runPort) throw new CoreEngineNotReadyError(what);
		return runPort;
	};
	const enableMode = (what: string): ChatModePort => {
		const port = options.chatMode?.();
		if (!port) throw new CoreEngineNotReadyError(what);
		return port;
	};
	const conversationOf = (conversationId?: string): string => {
		const id = conversationId ?? options.activeConversationId();
		if (!id) throw new CoreEngineNotReadyError("goals.conversation");
		return id;
	};

	const publishPlan = (conversationId: string, plan: PlanState | null): void => {
		options.emit({ type: "plan_updated", conversationId, plan });
		options.flushSnapshot();
	};

	const stepWrite = (
		conversationId: string | undefined,
		write: (store: PlanStore, id: string, sessionId?: string) => PlanState | null,
	): void => {
		const id = conversationOf(conversationId);
		const plans = planStore();
		const sessionId = options.sessionIdOf?.(id);
		publishPlan(id, write(plans, id, sessionId) ?? plans.getPlan(id, sessionId));
	};
	const applyPrefs = (patch: GoalPrefsPatch): void => {
		const store = prefsStore();
		const settings = store.getSettingsSnapshot(options.clientId);
		if (settings.goalModeEnabled === false) {
			options.emit({
				type: "notice",
				level: "warning",
				text: "目标模式已关闭：请先在设置「目标审查」中启用目标模式。",
				textEn: "Goal mode is off: enable it under Settings → Goal review first.",
			});
			options.flushSnapshot();
			return;
		}
		const current = store.getGoalPrefs(options.clientId) ?? DEFAULT_GOAL_PREFS;
		const next = mergeGoalPrefs({ ...DEFAULT_GOAL_PREFS, ...current }, patch);
		store.saveGoalPrefs(options.clientId, next);
		options.emit({ type: "goal_status", status: goalStatusOfPrefs(next) });
		options.flushSnapshot();
	};

	return {
		setGoal: (goal: string, opts?: GoalStartOptions) => enableRun("goals.setGoal").setGoal(goal, opts),
		clearGoal: (conversationId?: string) => enableRun("goals.clearGoal").clearGoal(conversationId),
		startGoalWizard: (text: string, opts?: GoalWizardOptions) =>
			enableRun("goals.startGoalWizard").startGoalWizard(text, opts),

		setGoalPrefs(opts?: GoalPrefsPatch) {
			applyPrefs(opts ?? {});
			return Promise.resolve();
		},

		updatePlan(
			steps: PlanStep[],
			activeStepId?: string | null,
			conversationId?: string,
			markdown?: string | null,
		): PlanState | null {
			const id = conversationOf(conversationId);
			const plan = planStore().setPlan(id, steps, activeStepId, options.sessionIdOf?.(id), markdown);
			publishPlan(id, plan.steps.length === 0 && !plan.markdown ? null : plan);
			return plan;
		},
		updatePlanStep(stepId: string, patch: Partial<PlanStep>, conversationId?: string) {
			stepWrite(conversationId, (plans, id, sessionId) => plans.updateStep(id, stepId, patch, sessionId));
		},
		deletePlanStep(stepId: string, conversationId?: string) {
			stepWrite(conversationId, (plans, id, sessionId) => plans.deleteStep(id, stepId, sessionId));
		},
		addPlanStep(step: PlanStep, afterStepId?: string, conversationId?: string) {
			stepWrite(conversationId, (plans, id, sessionId) => plans.addStep(id, step, afterStepId, sessionId));
		},

		planCleanHandoff(steps: PlanStep[], promptText: string) {
			const plans = planStore();
			const open = options.openConversation;
			const feed = options.feed;
			if (!open) throw new CoreEngineNotReadyError("planCleanHandoff.openConversation");
			if (!feed) throw new CoreEngineNotReadyError("planCleanHandoff.feed");
			const targetId = open();
			if (!targetId) throw new CoreEngineNotReadyError("planCleanHandoff.openConversation");
			const plan = plans.setPlan(targetId, steps, undefined, options.sessionIdOf?.(targetId));
			publishPlan(targetId, plan);
			return feed(promptText);
		},

		setPlanMode: (enabled: boolean, conversationId?: string) =>
			enableMode("planMode.set").setPlanMode(enabled, conversationId),
		setDelegateMode: (enabled: boolean, conversationId?: string) =>
			enableMode("delegateMode.set").setDelegateMode(enabled, conversationId),
	};
}
