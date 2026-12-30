import { describe, expect, it, vi } from "vitest";
import { guardLoadExtensionsResult, isPiSubagentsExtension } from "./subagent-schedule-guard.js";

describe("subagent schedule guard (#1280)", () => {
	it("recognizes pi-subagents by its signature tool set and leaves other extensions untouched", () => {
		expect(
			isPiSubagentsExtension({
				tools: new Map([
					["subagent", {}],
					["subagent_schedule", {}],
				]),
			} as any),
		).toBe(true);
		expect(isPiSubagentsExtension({ tools: new Map([["subagent", {}]]) } as any)).toBe(false);

		const otherHandler = vi.fn();
		const base = {
			extensions: [{ tools: new Map([["bash", {}]]), handlers: new Map([["session_start", [otherHandler]]]) }],
		} as any;
		const guarded = guardLoadExtensionsResult(base);
		expect(guarded.extensions[0]).toBe(base.extensions[0]);
	});

	it("suppresses ScheduledRunManager timers during session_start on guarded sessions only", async () => {
		const timersCreated: unknown[] = [];
		class ScheduledRunManagerImpl {
			bindSession() {
				this.arm(45 * 60_000);
			}
			arm(ms: number) {
				timersCreated.push(globalThis.setTimeout(() => {}, ms));
			}
		}
		const startHandler = vi.fn((_ev: unknown, _ctx: unknown) => {
			new ScheduledRunManagerImpl().bindSession();
		});
		const ext = {
			tools: new Map([
				["subagent", {}],
				["subagent_schedule", {}],
			]),
			handlers: new Map<string, Array<(...args: unknown[]) => unknown>>([["session_start", [startHandler]]]),
		};
		const base = { extensions: [ext] } as any;
		const guarded = guardLoadExtensionsResult(base);

		// 受守卫的 session_start：ScheduledRunManager 创建的 timer 被替换为无动作的哑句柄（没进入真实定时器队列）
		const realSetTimeout = globalThis.setTimeout;
		const handles: unknown[] = [];
		const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((cb: any, ms?: number, ...r: any[]) => {
			handles.push(realSetTimeout(cb, ms, ...r));
			return handles.at(-1);
		}) as any);
		await guarded.extensions[0]!.handlers!.get("session_start")![0]!({ type: "session_start" }, { cwd: "/w" });
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
		expect(handles.length).toBe(0);
		expect(timersCreated.length).toBe(1);

		// 普通扩展不受影响
		const other = vi.fn();
		const unguarded = guardLoadExtensionsResult({
			extensions: [{ tools: new Map([["bash", {}]]), handlers: new Map([["session_start", [other]]]) }],
		} as any);
		await unguarded.extensions[0]!.handlers!.get("session_start")![0]!({}, {});
		expect(other).toHaveBeenCalledTimes(1);
	});

	it("is idempotent and restores global setTimeout even if handler throws", async () => {
		const orig = globalThis.setTimeout;
		const throwing = () => {
			throw new Error("boom");
		};
		const guarded = guardLoadExtensionsResult({
			extensions: [
				{
					tools: new Map([
						["subagent", {}],
						["subagent_schedule", {}],
					]),
					handlers: new Map([["session_start", [throwing]]]),
				},
			],
		} as any);
		expect(() => guarded.extensions[0]!.handlers!.get("session_start")![0]!({}, {})).toThrow("boom");
		expect(globalThis.setTimeout).toBe(orig);
	});
});
