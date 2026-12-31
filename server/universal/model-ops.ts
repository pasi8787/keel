import type { CliEngineDiscoveryState, CliModelOverride, ModelInfo, ServerMessage } from "../../shared/protocol.js";
import { clampThinkingLevelToSupported, isThinkingLevel } from "../../shared/thinking-levels.js";
import type { ClientStateStore } from "../client-state.js";
import { toWireModel } from "../core/runtime/domains/models/catalog.js";
import { getModelThinkingLevelFromSettings, saveModelThinkingLevelToSettings } from "../model-resolver.js";
import { CliModelDiscoveryStore } from "./cli-model-discovery.js";
import type { BaseAgentDriver } from "./driver-base.js";
import { planModelFallback } from "./turn-plan.js";

export type ModelEntry = {
	id: string;
	name: string;
	provider: string;
	vision: boolean;
	contextWindow?: number;
	contextWindowSource?: "discovered" | "override" | "unknown";
};

export interface ModelOpsHost {
	engine(): string;
	cwd(): string;
	clientId(): string;
	agentDir(): string;
	dataDir?(): string;
	stateStore(): ClientStateStore | undefined;
	driver(): BaseAgentDriver;
	conversationDrivers(): Map<string, BaseAgentDriver>;
	modelsMap(): Map<string, ModelEntry>;
	modelsListed(): boolean;
	setModelsListed(value: boolean): void;
	firstModelListId(): string | undefined;
	setFirstModelListId(value: string | undefined): void;
	currentModel(): string;
	setCurrentModel(value: string): void;
	thinkingLevel(): string;
	setThinkingLevel(value: string): void;
	resolveCurrentModelInfo(): { id: string; name: string; provider: string; vision: boolean };
	send(message: ServerMessage): void;
	notice(level: "info" | "warning" | "error", text: string, textEn: string): void;
	flushSnapshot(): void;
}

export function isUniversalModelCompatible(host: ModelOpsHost, modelId: string): boolean {
	if (!modelId) return false;
	if (host.modelsMap().size === 0) return true;
	return host.modelsMap().has(modelId);
}

export function pickUniversalFallbackModel(host: ModelOpsHost): string | undefined {
	const engineDef = host.stateStore()?.getDefaultModel(host.engine())?.trim();
	if (engineDef && isUniversalModelCompatible(host, engineDef)) return engineDef;
	if (host.modelsMap().has("default")) return "default";
	return host.firstModelListId();
}

export async function applyUniversalModelToDrivers(host: ModelOpsHost, modelId: string): Promise<void> {
	const remembered = getModelThinkingLevelFromSettings(modelId, host.agentDir());
	if (remembered) {
		host.setThinkingLevel(remembered);
	}
	const drivers = new Set<BaseAgentDriver>([host.driver(), ...host.conversationDrivers().values()]);
	for (const driver of drivers) {
		if (driver.setModel) await driver.setModel(modelId);
		if (typeof driver.getSupportedThinkingLevels === "function") {
			const supported = driver.getSupportedThinkingLevels(modelId);
			if (supported.length > 0 && !supported.includes(host.thinkingLevel())) {
				host.setThinkingLevel(clampThinkingLevelToSupported(supported, host.thinkingLevel()));
			}
		}
		if (typeof driver.setThinkingLevel === "function") {
			driver.setThinkingLevel(host.thinkingLevel());
		}
	}
}

export async function listUniversalModels(host: ModelOpsHost, refresh = false): Promise<void> {
	const driver = host.driver();
	if (!driver.listModels) return;
	const models = await driver.listModels(refresh);
	const modelsMap = host.modelsMap();
	modelsMap.clear();
	const modelInfos: ModelInfo[] = models.map((m) => {
		const hasSlash = m.id.includes("/");
		const provider = m.provider ?? (hasSlash ? m.id.split("/")[0] : driver.id);
		const bareId = hasSlash ? m.id.slice(m.id.indexOf("/") + 1) : m.id;
		const baseWire = toWireModel({
			id: bareId,
			name: m.name,
			provider,
			reasoning: m.reasoning ?? false,
			input: m.input ?? (m.vision ? ["image"] : []),
		});
		const wire: ModelInfo = {
			...baseWire,
			...(m.input ? { input: [...m.input] } : {}),
			...(m.supportedThinkingLevels ? { supportedThinkingLevels: [...m.supportedThinkingLevels] } : {}),
			...(m.defaultThinkingLevel ? { defaultThinkingLevel: m.defaultThinkingLevel } : {}),
			...(typeof m.contextWindow === "number" && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
			...(m.contextWindowSource ? { contextWindowSource: m.contextWindowSource } : {}),
			...(m.discoverySource ? { discoverySource: m.discoverySource } : {}),
		};
		const entry = { ...wire, id: bareId };
		modelsMap.set(wire.id, entry);
		modelsMap.set(bareId, entry);
		return wire;
	});
	host.setModelsListed(true);
	host.setFirstModelListId(modelInfos[0]?.id);
	host.send({
		type: "models",
		models: modelInfos,
	});
	const fallbackPlan = planModelFallback({
		currentModel: host.currentModel(),
		hasModels: modelInfos.length > 0,
		isCompatible: isUniversalModelCompatible(host, host.currentModel()),
		fallback: pickUniversalFallbackModel(host),
	});
	if (fallbackPlan.switchTo) {
		const prevModel = host.currentModel();
		host.setCurrentModel(fallbackPlan.switchTo);
		await applyUniversalModelToDrivers(host, fallbackPlan.switchTo);
		const info = host.resolveCurrentModelInfo();
		if (prevModel && prevModel !== "default") {
			host.notice(
				"info",
				`检测到模型「${prevModel}」与当前引擎不兼容，已自动切换为默认模型「${info.name}」`,
				`Model "${prevModel}" is incompatible with the current engine; switched to default model "${info.name}"`,
			);
		}
	}
	host.flushSnapshot();
}

export async function setUniversalModel(host: ModelOpsHost, modelId: string): Promise<void> {
	const driver = host.driver();
	modelId = driver.normalizeModelId?.(modelId) ?? modelId;
	host.setCurrentModel(modelId);
	const stateStore = host.stateStore();
	if (stateStore) {
		stateStore.saveProjectModel(host.clientId(), host.cwd(), modelId, host.engine());
	}
	await applyUniversalModelToDrivers(host, modelId);
	const supportedLevels = driver.getSupportedThinkingLevels?.(modelId) ?? [];
	if (supportedLevels.length > 0 && !supportedLevels.includes(host.thinkingLevel())) {
		const fallbackLevel =
			(driver as { getDefaultThinkingLevel?: (id?: string) => string }).getDefaultThinkingLevel?.(modelId) ??
			(supportedLevels.includes("medium") ? "medium" : supportedLevels[0]);
		if (fallbackLevel) {
			setUniversalThinking(host, fallbackLevel);
		}
	}
	const info = host.resolveCurrentModelInfo();
	host.notice("info", `已切换到模型：${info.name}`, `Switched to model: ${info.name}`);
	host.flushSnapshot();
}

export function setUniversalThinking(host: ModelOpsHost, level: string): void {
	host.setThinkingLevel(level);
	for (const driver of new Set([host.driver(), ...host.conversationDrivers().values()])) {
		if (typeof driver.setThinkingLevel === "function") driver.setThinkingLevel(level);
	}

	if (host.currentModel() && isThinkingLevel(level)) {
		saveModelThinkingLevelToSettings(host.currentModel(), level, host.agentDir());
	}
	host.flushSnapshot();
}

export function setUniversalDefaultModel(host: ModelOpsHost, modelId: string): void {
	const stateStore = host.stateStore();
	if (stateStore) {
		stateStore.saveDefaultModel(modelId, host.engine());
	}
	host.send({ type: "default_model", modelId });
	host.notice(
		"info",
		`🌍 已设全局默认模型 ${modelId}（新项目自动使用，项目记忆优先）`,
		`🌍 Global default model set to ${modelId}`,
	);
	host.flushSnapshot();
}

export function pushUniversalDefaultModel(host: ModelOpsHost): void {
	const defModel = host.stateStore()?.getDefaultModel(host.engine());
	host.send({ type: "default_model", modelId: defModel || null });
}

export function clearUniversalDefaultModel(host: ModelOpsHost): void {
	const stateStore = host.stateStore();
	if (stateStore) {
		stateStore.saveDefaultModel("", host.engine());
	}
	host.send({ type: "default_model", modelId: null });
	host.notice("info", "🌍 已清除全局默认模型", "🌍 Global default model cleared");
	host.flushSnapshot();
}

function discoveryStoreFor(host: ModelOpsHost): CliModelDiscoveryStore | undefined {
	const dir = host.dataDir?.() || host.agentDir();
	return dir ? new CliModelDiscoveryStore(dir) : undefined;
}

export async function listUniversalCliModelDiscovery(
	host: ModelOpsHost,
	refresh = false,
	reqId?: number,
): Promise<void> {
	if (refresh || !host.modelsListed()) {
		await listUniversalModels(host, refresh).catch(() => {});
	}
	const engine = host.engine();
	const store = discoveryStoreFor(host);
	const raw = store?.getState(engine);
	const state: CliEngineDiscoveryState =
		raw && (raw.models.length > 0 || raw.status !== "empty")
			? raw
			: {
					engine,
					status: host.modelsMap().size > 0 ? "ok" : "empty",
					updatedAt: Date.now(),
					models: Array.from(host.modelsMap().values()).map((m) => ({
						id: m.id,
						name: m.name,
						provider: m.provider,
						vision: m.vision,
						...(typeof m.contextWindow === "number" && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
						contextWindowSource: m.contextWindowSource ?? "unknown",
						discoverySource: "builtin",
					})),
					overrides: raw?.overrides ?? {},
				};
	host.send({
		type: "cli_model_discovery",
		engine,
		state,
		...(reqId !== undefined ? { reqId } : {}),
	});
}

export async function setUniversalCliModelOverride(
	host: ModelOpsHost,
	modelId: string,
	override: CliModelOverride | null,
	reqId?: number,
): Promise<void> {
	const engine = host.engine();
	const store = discoveryStoreFor(host);
	if (!store) return;
	const state = store.setOverride(engine, modelId, override);
	await listUniversalModels(host, false).catch(() => {});
	host.flushSnapshot();
	host.send({
		type: "cli_model_discovery",
		engine,
		state,
		...(reqId !== undefined ? { reqId } : {}),
	});
}
