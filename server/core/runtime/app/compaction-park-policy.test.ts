import { describe, expect, it } from "vitest";
import { Conversation } from "../kernel/conversation/conversation.js";
import { ConversationRegistry } from "../kernel/conversation/index.js";
import { TurnRunner } from "../domains/turns/turn-runner.js";
import { ClientRuntime } from "./client-runtime.js";
import { TurnSubmission } from "./turn-submission.js";
import { subscribeSessionCompactionAndRetry } from "./session-compaction.js";
import { renderSubagentNotice } from "../../../../shared/subagent-notices.js";

const notice = renderSubagentNotice([{ id: "child", type: "worker", title: "test", state: "done", output: "ok" }]);

type CaseResult = { actions: string[]; original: string; extraPrompts: string[] };

async function runScenario(
	input: "notice" | "queue" | "mixed" | "direct",
	compact: boolean,
	state: "running" | "idle" | "tool" = "running",
): Promise<CaseResult> {
	const conv = new Conversation({
		id: "test",
		clientId: "c",
		title: "test",
		kind: "user",
		createdAt: 0,
		cwd: process.cwd(),
	});
	const registry = new ConversationRegistry<Conversation>();
	registry.add(conv);
	registry.activate(conv.id);
	const turns = new TurnRunner({ clock: { now: () => Date.now(), after: async (_ms: number) => {} } as any });
	let emit!: (e: unknown) => void;
	let drain!: Promise<boolean>;
	let settled = false;
	const actions: string[] = [];
	const extraPrompts: string[] = [];
	let holdResolve!: () => void;
	const hold = new Promise<void>((r) => (holdResolve = r));

	const session: any = {
		subscribe(cb: (e: unknown) => void) {
			emit = cb;
		},
		async prompt(text: string, opts: any) {
			if (text === "original") return hold;
			const kind = text === notice ? "notice" : text === "queued" ? "queue" : text === "direct" ? "direct" : "other";
			if (kind === "other") extraPrompts.push(text);
			actions.push(kind + ":" + (opts?.streamingBehavior ?? "none"));
			opts?.preflightResult?.(turns.isStreaming(conv.id) && !settled ? "queued" : "started");
			return undefined;
		},
		async abort() {
			actions.push("ABORT");
			emit({ type: "agent_settled", aborted: true });
			holdResolve();
		},
	};

	const submission = new TurnSubmission({
		registry,
		sessions: { ensure: async () => ({ session }) } as any,
		turns,
		transport: { send() {}, isClosed: () => false } as any,
		turnInFlight: new Set(),
		isDisposed: () => false,
		publisher: { request() {} },
		pushConversations() {},
		createConversation: () => conv,
		flushConversation() {},
		onTurnError(_: string, err: unknown) {
			throw err;
		},
	} as any);
	const runtime = {
		registry,
		options: { sessions: { ensure: async () => ({ session }) } },
		turns,
		parkTurn: (id: string, t: any, policy?: "notice" | "queue" | "direct") => submission.park(id, t, policy),
	};

	subscribeSessionCompactionAndRetry({
		session,
		conv,
		requestPublish() {},
		requestOwnerPublish() {},
		trackToolEvent: (e: unknown) => turns.trackToolEvent(conv.id, e),
		drainParkedPrompts: () => {
			drain = submission.drainParked(conv.id);
		},
	} as any);

	const originalPromise = turns.start(conv, session, "original").then((r) => {
		settled = true;
		return r;
	});
	if (state === "tool") emit({ type: "tool_execution_start", toolCallId: "t", toolName: "bash" });
	if (compact) emit({ type: "compaction_start", reason: "threshold" });
	if (input === "notice" || input === "mixed") {
		await ClientRuntime.prototype.noteConversation.call(runtime as any, conv.id, notice);
	}
	if (input === "queue" || input === "mixed") {
		expect((await submission.submit("queued", true, conv)).ok).toBe(true);
	}
	if (input === "direct") expect((await submission.submit("direct", false, conv)).ok).toBe(true);

	if (compact) {
		expect(actions).toEqual([]);
		if (state === "idle") {
			holdResolve();
			await originalPromise;
		}
		emit({ type: "compaction_end", reason: "threshold" });
		await drain!;
	}
	holdResolve();
	const outcome = await originalPromise;
	await new Promise((r) => setTimeout(r, 20));
	return { actions, original: outcome, extraPrompts };
}

describe("压缩暂存回投保留原投递策略（#1281）", () => {
	const cases: Array<
		[Parameters<typeof runScenario>[0], boolean, Parameters<typeof runScenario>[2], string[], string]
	> = [
		["notice", false, "running", ["notice:steer"], "done"],
		["notice", true, "running", ["notice:steer"], "done"],
		["notice", true, "idle", ["notice:steer"], "done"],
		["notice", true, "tool", ["notice:steer"], "done"],
		["queue", false, "running", ["queue:followUp"], "done"],
		["queue", true, "running", ["queue:followUp"], "done"],
		["queue", true, "tool", ["queue:followUp"], "done"],
		["mixed", true, "running", ["notice:steer", "queue:followUp"], "done"],
		["direct", true, "running", ["ABORT", "direct:steer"], "aborted"],
		["direct", false, "running", ["ABORT", "direct:steer"], "aborted"],
	];

	for (const [input, compact, state, expected, expectedOutcome] of cases) {
		it(`${input} compact=${compact} state=${state} -> ${expected.join(" -> ")}`, async () => {
			const res = await runScenario(input, compact, state);
			expect(res.actions).toEqual(expected);
			expect(res.original).toBe(expectedOutcome);
		});
	}

	it("再次遇压缩重暂存时仍保留 queue 策略，不 abort、不变 steer", async () => {
		const conv = new Conversation({ id: "re", clientId: "c", title: "t", kind: "user", cwd: "/w", createdAt: 0 });
		const registry = new ConversationRegistry<Conversation>();
		registry.add(conv);
		registry.activate(conv.id);
		conv.setCompaction({ reason: "threshold", startedAt: 1, phase: "running" });
		const calls: string[] = [];
		let rejectOnce = true;
		const sub = new TurnSubmission({
			registry,
			sessions: {
				ensure: async () => ({
					session: {
						prompt: async (_t: string, opts: any) => {
							if (rejectOnce) throw new Error("compaction is in progress");
							calls.push("prompt:" + opts?.streamingBehavior);
						},
						abort: async () => calls.push("abort"),
					},
				}),
			} as any,
			turns: {
				start: async (_c: any, session: any, input: any, opts: any) => {
					await session.prompt(input.text, { streamingBehavior: opts?.deliverAs });
					return "done";
				},
				whenIdle: async () => {},
				hasActiveTool: () => false,
			} as any,
			publisher: { request() {} },
			transport: { send() {}, isClosed: () => false },
			turnInFlight: new Set(),
			isDisposed: () => false,
			pushConversations() {},
			createConversation: () => conv,
			flushConversation() {},
		} as any);
		await sub.submit("queued", true, conv);
		conv.setCompaction(null);
		await sub.drainParked(conv.id);
		expect(calls).toEqual([]);
		rejectOnce = false;
		expect(await sub.drainParked(conv.id)).toBe(true);
		expect(calls).toEqual(["prompt:followUp"]);
	});
});
