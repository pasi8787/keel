import { describe, expect, it } from "vitest";
import {
	isSubagentTerminal,
	makeSubagentTool,
	type SubagentSnapshot,
	type SubagentToolHost,
} from "../../server/subagents.js";
import { SubagentRegistry } from "../../server/core/runtime/domains/subagents/registry.js";
import { createSubagentToolHost } from "../../server/core/runtime/domains/subagents/host.js";

/**
 * Regression guard for the wait_all event-loop spin: when a watched child is settled
 * in the registry but its snapshot still reports `streaming: true` (mid-turn complete),
 * `registry.waitForSettle` wakes instantly (settled ids resolve without a timer) while
 * `isSubagentTerminal` keeps the id pending. Without a no-progress guard the loop then
 * awaits only already-resolved promises — a pure microtask chain that starves the event
 * loop until the wait cap (~16 min of total unresponsiveness).
 *
 * The loop must yield a real macrotask when a wake makes no pending-set progress, and
 * must still collect/terminate with unchanged timeout/stall/collect semantics.
 */

const CHILD = "child-waitall-spin";

function makeSnapshot(overrides?: Partial<SubagentSnapshot>): SubagentSnapshot {
	return {
		convId: CHILD,
		type: "general",
		title: "spin child",
		prompt: "p",
		// registry settled the run (state "done")…
		state: "done",
		// …but the conversation projection still reports phase "running":
		streaming: true,
		messageCount: 2,
		output: "",
		...overrides,
	};
}

function makeSettledRegistry(): SubagentRegistry {
	const registry = new SubagentRegistry({ now: () => Date.now() });
	registry.register({ id: CHILD, parentId: "parent", title: "t", type: "general" });
	registry.settle(CHILD, { state: "done" });
	return registry;
}

function makeCountingHost(
	registry: SubagentRegistry,
	snapshot: SubagentSnapshot,
): { host: SubagentToolHost; count: () => number } {
	const realHost = createSubagentToolHost({
		registry,
		snapshots: {
			get: (id) => (id === CHILD ? snapshot : undefined),
			list: () => [snapshot],
		},
		spawn: async () => {
			throw new Error("unused");
		},
		stop: async () => {},
		steer: async () => {},
		templates: () => [],
		now: () => Date.now(),
	});
	let settleWaits = 0;
	const host: SubagentToolHost = {
		...realHost,
		waitForSubagentSettle: async (ids, opts) => {
			settleWaits++;
			return realHost.waitForSubagentSettle(ids, opts);
		},
	};
	return { host, count: () => settleWaits };
}

async function runWaitAll(
	host: SubagentToolHost,
	timeoutSeconds: number,
): Promise<{ text: string; elapsedMs: number }> {
	const tool = makeSubagentTool(host, () => "en");
	const startedAt = Date.now();
	const result = (await tool.execute!(
		"t1",
		{ action: "wait_all", runIds: [CHILD], timeoutSeconds } as never,
		undefined,
		undefined,
		{ cwd: "/tmp" } as never,
	)) as { content: { text: string }[] };
	return { text: result.content[0].text, elapsedMs: Date.now() - startedAt };
}

function withStallDisabled<T>(fn: () => Promise<T>): Promise<T> {
	const prev = process.env.KEEL_SUBAGENT_STALL_MS;
	process.env.KEEL_SUBAGENT_STALL_MS = "0";
	return fn().finally(() => {
		if (prev === undefined) delete process.env.KEEL_SUBAGENT_STALL_MS;
		else process.env.KEEL_SUBAGENT_STALL_MS = prev;
	});
}

describe("wait_all no-progress guard (settled registry + streaming snapshot)", () => {
	it("pin: registry wakes settled ids instantly without scheduling a timer", async () => {
		let timerSchedules = 0;
		const registry = new SubagentRegistry({
			now: () => Date.now(),
			setTimer: (callback, ms) => {
				timerSchedules++;
				return setTimeout(callback, ms);
			},
			clearTimer: (handle) => clearTimeout(handle),
		});
		registry.register({ id: CHILD, parentId: "parent", title: "t", type: "general" });
		registry.settle(CHILD, { state: "done" });

		const result = await registry.waitForSettle([CHILD], { timeoutMs: 30_000 });

		expect(result).toEqual({ reason: "settled", id: CHILD });
		expect(timerSchedules).toBe(0);

		registry.register({ id: "child-live", parentId: "parent", title: "t", type: "general" });
		const live = registry.waitForSettle(["child-live"], { timeoutMs: 30_000 });
		expect(timerSchedules).toBe(1);
		registry.settle("child-live", { state: "done" });
		expect(await live).toEqual({ reason: "settled", id: "child-live" });
	});

	it("yields a real macrotask when a wake makes no pending-set progress, and still times out correctly", async () => {
		await withStallDisabled(async () => {
			const registry = makeSettledRegistry();
			const snapshot = makeSnapshot();
			// The mismatch the guard exists for: registry says settled, tool predicate says pending.
			expect(registry.get(CHILD)?.settledAt).toBeDefined();
			expect(isSubagentTerminal(snapshot)).toBe(false);

			const { host, count } = makeCountingHost(registry, snapshot);

			// Canary: if ANY macrotask ran during the wait, this fires.
			let canaryFired = false;
			setTimeout(() => {
				canaryFired = true;
			}, 0);

			const { text, elapsedMs } = await runWaitAll(host, 1);

			// (1) No event-loop starvation: the loop yielded a real macrotask.
			expect(canaryFired).toBe(true);

			// (2) Termination semantics unchanged: wait cap fires, correct report.
			expect(elapsedMs).toBeGreaterThanOrEqual(900);
			expect(elapsedMs).toBeLessThan(10_000);
			expect(text).toContain("Wait timed out after 1s");
			expect(text).toContain("1 still running");
			expect(text).not.toContain("collected");

			// (3) Out of the microtask-spin regime: the pre-fix loop burned ~1.7M
			// iterations/sec here; each yielded macrotask caps the rate near 1k/s.
			expect(count(), `settleWaits=${count()} elapsed=${elapsedMs}ms`).toBeLessThan(200_000);

			// State untouched by the guard.
			expect(registry.get(CHILD)?.settledAt).toBeDefined();
			expect(snapshot.streaming).toBe(true);
		});
	}, 30_000);

	it("still collects the child when its snapshot settles mid-wait", async () => {
		await withStallDisabled(async () => {
			const registry = makeSettledRegistry();
			const snapshot = makeSnapshot();
			const { host, count } = makeCountingHost(registry, snapshot);

			// Simulate the child's turn finishing while the parent waits.
			setTimeout(() => {
				snapshot.streaming = false;
			}, 50);

			const { text, elapsedMs } = await runWaitAll(host, 2);

			expect(text).toContain("collected");
			expect(elapsedMs).toBeGreaterThanOrEqual(40);
			expect(elapsedMs).toBeLessThan(2000);
			expect(count()).toBeGreaterThan(0);
			expect(isSubagentTerminal(snapshot)).toBe(true);
		});
	}, 30_000);

	it("control: consistent state (settled + not streaming) collects immediately without waiting", async () => {
		const registry = makeSettledRegistry();
		const snapshot = makeSnapshot({ streaming: false });
		const { host, count } = makeCountingHost(registry, snapshot);

		const { text, elapsedMs } = await runWaitAll(host, 1);

		expect(text).toContain("collected");
		expect(count()).toBe(0);
		expect(elapsedMs).toBeLessThan(500);
	});
});
