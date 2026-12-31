import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerMessage } from "../../shared/protocol.js";
import { CliModelDiscoveryStore } from "./cli-model-discovery.js";
import { listUniversalCliModelDiscovery, setUniversalCliModelOverride, type ModelOpsHost } from "./model-ops.js";

const dirs: string[] = [];

afterEach(() => {
	while (dirs.length > 0) {
		const d = dirs.pop()!;
		rmSync(d, { recursive: true, force: true });
	}
});

function createHost(dataDir: string): { host: ModelOpsHost; sent: ServerMessage[] } {
	const sent: ServerMessage[] = [];
	const modelsMap = new Map();
	let listed = false;
	let currentModel = "gpt-5";
	let thinkingLevel = "medium";
	const host: ModelOpsHost = {
		engine: () => "codex",
		cwd: () => dataDir,
		clientId: () => "c-1",
		agentDir: () => dataDir,
		dataDir: () => dataDir,
		stateStore: () => undefined,
		driver: () =>
			({
				id: "codex",
				listModels: async () => [
					{
						id: "gpt-5",
						name: "GPT-5",
						provider: "codex",
						reasoning: true,
						vision: true,
						supportedThinkingLevels: ["low", "medium", "high"],
						defaultThinkingLevel: "medium",
						discoverySource: "discovered",
						contextWindowSource: "unknown",
					},
				],
			}) as never,
		conversationDrivers: () => new Map(),
		modelsMap: () => modelsMap,
		modelsListed: () => listed,
		setModelsListed: (v) => {
			listed = v;
		},
		firstModelListId: () => "gpt-5",
		setFirstModelListId: () => {},
		currentModel: () => currentModel,
		setCurrentModel: (v) => {
			currentModel = v;
		},
		thinkingLevel: () => thinkingLevel,
		setThinkingLevel: (v) => {
			thinkingLevel = v;
		},
		resolveCurrentModelInfo: () => ({ id: currentModel, name: "GPT-5", provider: "codex", vision: true }),
		send: (msg) => {
			sent.push(msg);
		},
		notice: () => {},
		flushSnapshot: () => {},
	};
	return { host, sent };
}

describe("universal cli model discovery & override", () => {
	it("listUniversalCliModelDiscovery 返回当前引擎发现状态，setUniversalCliModelOverride 持久化并立即生效", async () => {
		const dir = mkdtempSync(join(tmpdir(), "keel-cli-discovery-"));
		dirs.push(dir);
		const store = new CliModelDiscoveryStore(dir);
		store.recordSuccess("codex", [
			{
				id: "gpt-5",
				name: "GPT-5",
				provider: "codex",
				reasoning: true,
				vision: true,
				supportedThinkingLevels: ["low", "medium", "high"],
				defaultThinkingLevel: "medium",
				contextWindowSource: "unknown",
			},
		]);

		const { host, sent } = createHost(dir);
		await listUniversalCliModelDiscovery(host, false, 1);
		const first = sent.find((m) => m.type === "cli_model_discovery");
		expect(first).toBeDefined();
		if (first?.type === "cli_model_discovery") {
			expect(first.engine).toBe("codex");
			expect(first.state.status).toBe("ok");
			expect(first.state.models[0].contextWindowSource).toBe("unknown");
		}

		sent.length = 0;
		await setUniversalCliModelOverride(
			host,
			"gpt-5",
			{ name: "GPT-5 Custom", contextWindow: 400_000, supportedThinkingLevels: ["medium", "xhigh"] },
			2,
		);
		const updated = sent.find((m) => m.type === "cli_model_discovery");
		expect(updated).toBeDefined();
		if (updated?.type === "cli_model_discovery") {
			expect(updated.state.models[0].name).toBe("GPT-5 Custom");
			expect(updated.state.models[0].contextWindow).toBe(400_000);
			expect(updated.state.models[0].contextWindowSource).toBe("override");
			expect(updated.state.models[0].discoverySource).toBe("override");
			expect(updated.state.models[0].supportedThinkingLevels).toEqual(["medium", "xhigh"]);
		}

		sent.length = 0;
		await setUniversalCliModelOverride(host, "gpt-5", null, 3);
		const cleared = sent.find((m) => m.type === "cli_model_discovery");
		if (cleared?.type === "cli_model_discovery") {
			expect(cleared.state.models[0].name).toBe("GPT-5");
			expect(cleared.state.models[0].contextWindowSource).toBe("unknown");
			expect(cleared.state.models[0].discoverySource).toBe("discovered");
		}
	});
});
