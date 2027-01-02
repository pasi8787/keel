import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { CompactionPatchHooks, SettingsFramePort } from "./core/runtime/contracts/settings.js";
import type {
	LazyCatalogInput,
	PromptRenderCapable,
	PromptRenderInput,
} from "./core/runtime/contracts/prompt-render.js";
import { lazyCatalogInput, lazyEffectiveOf, lazyOnDemandOf } from "./core/runtime/domains/tools/lazy-state.js";
import type { McpServerInventory } from "./core/runtime/contracts/plugins.js";
import type { CoreSettingsSinks } from "./core/runtime/app/core-engine.js";
import { ApprovalRulesStore } from "./core/runtime/approval-rules.js";
import { SubagentTemplatesStore } from "./core/runtime/subagent-templates.js";
import { isTraditionalLocale, resolveServerLang } from "./core/runtime/i18n.js";
import { normalizeRetryMaxAttempts, normalizeSkillList, type ClientStateStore } from "./client-state.js";
import type { MarkerService } from "./marker-service.js";
import { currentCorePluginsHandle } from "./core-plugins-handle.js";
import { SettingsService, type SettingsHost } from "./settings-service.js";
import { applyQueueModesToSession } from "./queue-modes.js";
import { contextWindowOf, modelKeyOf } from "./agent-formatters.js";
import { DEFAULT_COMPACTION_RESERVE_TOKENS, effectiveSoftCap, softCapReserveFor } from "./soft-cap.js";
import { installCompactionInstructions } from "./compaction-instructions.js";
import {
	applyAgentToolsGating,
	effectiveDisabledAgentTools,
	normalizeLazyOnDemandList,
	lazyLoadingDisabledTools,
	presetShowsSkillCatalog,
} from "../shared/tool-catalog.js";
import { LOAD_TOOLS_TOOL_NAME } from "./core/runtime/tool-names.js";
import {
	applyToolPromptOverrides,
	effectiveToolPrompt,
	toolPromptOverrideOf,
	type ToolPromptSessionLike,
} from "./tool-prompt-overrides.js";
import {
	BUILTIN_SOUL,
	buildToolsSchemaText,
	renderPromptTemplate,
	resolveSectionTexts,
	type PromptComposerInputs,
	type ToolSchemaEntry,
} from "./prompt-composer.js";
import { getBotExecution } from "./device-center/bot-execution.js";
import { getBotChatCapability } from "./device-center/bot-chat.js";
import { composeBotSystemPrompt, resolveBotPromptSections } from "./device-center/bot-prompt.js";
import { renderMainCompose } from "./prompt-assembler.js";
import { formatCompactSignature } from "./tool-signature.js";
import { readPromptBase } from "./prompt-base-store.js";
import { fillSkillContents } from "./skill-content-filler.js";
import { discoverDiskSkills, type DiscoveredSkill } from "./skill-discovery.js";
import { formatCwdForPrompt } from "./remote-ssh-service.js";
import { isRemoteWorkspaceUri, restoreWorkspaceUriFromSessionDir } from "./core/runtime/remote-workspace.js";
import { getPkgRoot } from "./pkg-info.js";
import { appendConstraints, buildPlatformConstraints } from "./platform-constraints.js";
import { getSharedMemoryService } from "./memory/index.js";
import type { ConversationAgentProfile } from "./core/runtime/contracts/agent-profile.js";

export interface CoreSettingsAdapterOptions extends CoreSettingsSinks {
	stateStore: ClientStateStore;

	markers?: MarkerService;

	templates?: SubagentTemplatesStore;

	approvalRules?: ApprovalRulesStore;
}

type HostSession = ReturnType<SettingsHost["getSession"]>;

const EMPTY_MCP: McpServerInventory = { servers: [], globalPath: "", projectPath: "" };

/**
 * 磁盘技能扫描缓存（P2-2）：`computePromptSnapshot` 每次设置推送、每个 agent 轮都会跑，
 * 而 `discoverDiskSkills` 是同步全盘扫描（readdir + readFileSync 每个 SKILL.md）。
 * 按 (realCwd, agentDir) 键加粗粒度 TTL 缓存；磁盘在这窗口内变了最坏也就是过期后才看见。
 */
const DISK_SKILL_SCAN_TTL_MS = 30_000;
/** 键容量上限：(cwd, agentDir) 组合理论上很多（多项目 / 沙盒），超限逐出最旧键，防止无界增长。 */
const DISK_SKILL_SCAN_CACHE_MAX_KEYS = 64;
const diskSkillScanCache = new Map<string, { at: number; skills: DiscoveredSkill[] }>();

function cachedDiscoverDiskSkills(opts: { cwd: string; agentDir?: string }): DiscoveredSkill[] {
	// 远程工作区 URI（ssh://...）不是本地路径：扫本地盘无意义，直接短路（也不污染缓存键）。
	if (isRemoteWorkspaceUri(opts.cwd)) return [];
	// realpath 规范化：符号链接别名（如 macOS 的 /tmp 与 /private/tmp）与真实目录共享同一缓存键，
	// 扫描 cwd 也传真实路径，技能 filePath/dirPath 稳定落在真实路径；路径不存在时保留原串。
	const cwd = canonicalPath(opts.cwd);
	const agentDir = opts.agentDir ? canonicalPath(opts.agentDir) : undefined;
	const key = `${cwd}\u0000${agentDir ?? ""}`;
	const now = Date.now();
	const hit = diskSkillScanCache.get(key);
	if (hit && now - hit.at < DISK_SKILL_SCAN_TTL_MS) return hit.skills;
	const skills = discoverDiskSkills({ cwd, agentDir });
	diskSkillScanCache.set(key, { at: now, skills });
	// Map 的迭代序 = 插入序（重插已有键不改变位置）：超限时从头部逐出，最旧的先走。
	while (diskSkillScanCache.size > DISK_SKILL_SCAN_CACHE_MAX_KEYS) {
		const oldest = diskSkillScanCache.keys().next().value;
		if (oldest === undefined) break;
		diskSkillScanCache.delete(oldest);
	}
	return skills;
}

/** 存在则 realpath（跟随符号链接到真实路径），解析失败（不存在/权限）保留原串。 */
function canonicalPath(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

export function createCoreSettingsAdapter(
	options: CoreSettingsAdapterOptions,
): SettingsFramePort & PromptRenderCapable {
	const { service, host, approvalRules, stateStore, clientId } = createCoreSettingsService(options);

	const sessionReady = (): boolean => {
		try {
			options.getSession();
			return true;
		} catch {
			return false;
		}
	};
	return {
		push: () => {
			if (options.isClosed()) return;
			if (!sessionReady()) return;
			service.push();
		},
		refreshResources: () => service.refreshResources(),
		set: (partial) => service.set(partial as Parameters<SettingsService["set"]>[0]),

		savePreset: (name, groups) => service.savePreset(name, groups),
		applyPreset: (name) => service.applyPreset(name),
		deletePreset: (name) => service.deletePreset(name),
		exportPreset: (msg) => service.exportPreset(msg),
		importPreset: (msg) => service.importPreset(msg),
		importPresetFromUrl: (msg) => service.importPresetFromUrl(msg),
		pushPresetCatalog: (msg) => service.pushPresetCatalog(msg),
		sharePreset: (msg) => service.sharePreset(msg),

		saveApprovalRule: (rule) => service.saveApprovalRule(rule),
		saveApprovalRules: (rules) => service.saveApprovalRules(rules),
		deleteApprovalRule: (id) => service.deleteApprovalRule(id),
		resetBuiltinApprovalRule: (id) => service.resetBuiltinApprovalRule(id),
		approvalRules: () => approvalRules.list(),

		applySessionOverrides: (session) => host.applySessionOverrides?.(session),
		applyCompactionOverrides: (session) => host.applyCompactionOverrides(session),
		installCompactionPatch: (session, hooks) => host.installCompactionPatch?.(session, hooks),
		applyCompactionBoundary: (session, keepRecentTokens) => host.applyCompactionBoundary?.(session, keepRecentTokens),

		saveTemplate: (template) => service.saveTemplate(template),
		deleteTemplate: (name) => service.deleteTemplate(name),

		subagentTemplates: () => service.subagentTemplateViews(),

		applyRuntime: () => service.applyRuntime(),

		promptRender: { render: (input) => renderTurnPrompt(options, input) },
		setDisabledMarkers: options.markers ? (names) => options.markers?.setDisabledMarkers(names) : undefined,
		async setLocale(locale: string): Promise<void> {
			const code = locale.trim().slice(0, 16);
			if (!code) return;
			const prev = options.lang.get();
			const wasTraditional = isTraditionalLocale(options.lang.get());
			stateStore.saveLocale(clientId, code);
			const next = resolveServerLang(code);
			options.lang.set(next);

			if (next === prev) {
				if (isTraditionalLocale(code) !== wasTraditional) service.push();
				return;
			}
			await service.applyRuntime();
		},
	};
}

export function createCoreSettingsService(options: CoreSettingsAdapterOptions): {
	service: SettingsService;
	host: ReturnType<typeof createCoreSettingsHost>;
	approvalRules: ApprovalRulesStore;
	stateStore: ClientStateStore;
	clientId: string;
} {
	const templates =
		options.templates ?? new SubagentTemplatesStore(join(options.stateStore.dataDir, "subagent-templates.json"));
	const approvalRules =
		options.approvalRules ?? new ApprovalRulesStore(join(options.stateStore.dataDir, "approval-rules.json"));
	const host = createCoreSettingsHost(options);
	const service = new SettingsService(host, templates, approvalRules);
	return { service, host, approvalRules, stateStore: options.stateStore, clientId: options.clientId };
}
/**
 * promptSnapshot 的每轮 target：只在「这一轮的 cwd / 白名单与构造时不同」时传。
 * `host.promptSnapshot(session?, target?)` 透传到这里。
 */
export interface PromptSnapshotTarget {
	/** 这一轮的 cwd（`before_agent_start` 的 `ctx.cwd`）；缺省 = 适配器构造时那份。 */
	cwd?: string;
	/** 内核算好的目录口径（常驻基线 + 按需目录）；缺省 = 按设置现算（设置帧预览走这条）。 */
	tools?: LazyCatalogInput;
	/** Bot 禁用全局系统提示词时，只保留工具 / 技能 / 工作目录等必要环境段。 */
	skipGlobalPrompt?: boolean;
	/** Bot 技能白名单：存在时仅保留白名单内的技能。 */
	allowedSkills?: readonly string[];
	/** 会话级智能体档案（提示词 / 技能白名单）；未设置时与全局完全一致。 */
	agentProfile?: ConversationAgentProfile;
}

export function computePromptSnapshot(
	options: CoreSettingsAdapterOptions,
	sessionArg?: unknown,
	target?: PromptSnapshotTarget,
): {
	full: string;
	texts: Record<string, string>;
	toolsSchema: string;
} {
	try {
		let session: any;
		if (sessionArg !== undefined) session = sessionArg;
		else {
			try {
				session = options.getSession();
			} catch {
				return { full: "", texts: {}, toolsSchema: "" };
			}
		}
		if (!session) return { full: "", texts: {}, toolsSchema: "" };

		const cwd = target?.cwd ?? options.cwd;
		const settings = options.stateStore.getSettings(options.clientId);
		const active: string[] = typeof session.getActiveToolNames === "function" ? session.getActiveToolNames() : [];
		const schemaEntries: ToolSchemaEntry[] = [];
		for (const name of active) {
			const def = session.getToolDefinition?.(name);
			if (!def) continue;
			const eff = effectiveToolPrompt(def, toolPromptOverrideOf(settings.toolPromptOverrides, name));
			schemaEntries.push({
				name,
				description: eff.description,
				parameters: def.parameters,
			});
		}
		const toolsSchema = buildToolsSchemaText(schemaEntries);

		const loader = session.resourceLoader;
		const preset = settings.defaultAgentPreset ?? "standard";
		const promptBase = readPromptBase(loader);
		const realCwd = restoreWorkspaceUriFromSessionDir(cwd);

		const onDemandList = lazyOnDemandOf(settings);
		const lazyOn = lazyEffectiveOf(settings);

		const allNames: string[] =
			typeof session.getAllTools === "function" ? session.getAllTools().map((t: any) => t.name) : active;
		const profileAllowedTools = Array.isArray(target?.agentProfile?.tools) ? target.agentProfile.tools : undefined;
		const profileAllowedSet = profileAllowedTools ? new Set(profileAllowedTools) : undefined;
		const partition =
			target?.tools ??
			(lazyOn
				? lazyCatalogInput({ all: allNames, allowed: profileAllowedSet ?? allNames, onDemand: onDemandList })
				: undefined);
		const catalogNames: string[] = partition ? [...partition.catalog] : allNames;
		const snippets: Record<string, string> = {};
		for (const name of catalogNames) {
			const def = session.getToolDefinition?.(name);
			if (!def) continue;
			const ov = toolPromptOverrideOf(settings.toolPromptOverrides, name);
			const eff = effectiveToolPrompt(def, ov);
			if (eff.promptSnippet && eff.promptSnippet.trim() && (lazyOn || ov?.promptSnippet)) {
				snippets[name] = eff.promptSnippet.trim();
			}
		}

		const signatures: Record<string, string> = {};
		if (partition) {
			for (const name of catalogNames) {
				const def = session.getToolDefinition?.(name);
				if (!def?.parameters) continue;
				const sig = formatCompactSignature(def.parameters);
				if (sig) signatures[name] = sig;
			}
		}

		const showSkills = presetShowsSkillCatalog(preset);
		const rawSkillsAll = showSkills
			? (() => {
					const sdkSkills: Array<{ name: string; description: string; filePath: string }> = (
						loader?.getSkills?.()?.skills ?? []
					).map((s: any) => ({
						name: s.name,
						description: s.description ?? "",
						filePath: s.filePath ?? "",
					}));
					// 提示词口径对齐：SDK 只扫 `.pi/skills` / `<agentDir>/skills`，把 SDK 看不到的
					// 多智能体目录（`.agents/skills` 等）里的技能补进来；名字按忽略大小写去重、SDK 条目优先，
					// 再把设置里禁用的技能从并集里拿掉。
					const sdkNames = new Set(sdkSkills.map((s) => String(s.name).toLowerCase()));
					let diskSkills: ReturnType<typeof discoverDiskSkills> = [];
					try {
						diskSkills = cachedDiscoverDiskSkills({ cwd: realCwd, agentDir: options.agentDir });
					} catch {
						diskSkills = [];
					}
					const diskExtra = diskSkills
						.filter((s) => !s.disableModelInvocation && !sdkNames.has(s.name.toLowerCase()))
						.map((s) => ({ name: s.name, description: s.description, filePath: s.filePath }));
					const disabled = new Set((settings.disabledSkills ?? []).map((n) => n.toLowerCase()));
					return [...sdkSkills, ...diskExtra].filter((s) => !disabled.has(s.name.toLowerCase()));
				})()
			: [];
		const allowedSkillNames = target?.allowedSkills ?? target?.agentProfile?.skills;
		const allowedSkillSet = allowedSkillNames
			? new Set(allowedSkillNames.map((n) => n.toLowerCase()))
			: undefined;
		const rawSkills = allowedSkillSet
			? rawSkillsAll.filter((s: { name: string }) => allowedSkillSet.has(s.name.toLowerCase()))
			: rawSkillsAll;
		const effectiveSkills = showSkills
			? fillSkillContents(rawSkills, settings.skillsFullText, {
					maxFileBytes: settings.skillsMaxFileBytes,
					maxTotalBytes: settings.skillsFullTextMaxBytes,
				})
			: [];

		const inputs: PromptComposerInputs = {
			cwd: formatCwdForPrompt(realCwd),
			systemPromptFile: promptBase.soul || undefined,
			builtinSoul: BUILTIN_SOUL,
			selectedTools: partition ? [...partition.resident] : active,
			toolSnippets: snippets,
			...(lazyOn ? { lazy: true, catalogTools: catalogNames, toolSignatures: signatures } : {}),
			pluginDocs: join(getPkgRoot(), "docs", "architecture-plugins.md"),
			pluginSdk: join(getPkgRoot(), "plugin-sdk"),
			pluginsDir: join(options.stateStore.dataDir, "plugins"),
			appendFiles: [...promptBase.append],
			markersGuidance: options.markers?.buildGuidance?.() ?? "",
			lang: options.lang.get(),
			contextFiles: loader?.getAgentsFiles?.()?.agentsFiles ?? [],
			skills: effectiveSkills,
			skillsFullText: showSkills ? normalizeSkillList(settings.skillsFullText) : [],
			skillsCatalogMaxDesc: settings.skillsCatalogMaxDesc,
			skillsCatalogShowLocation: settings.skillsCatalogShowLocation,
			skillsCatalogBudget: settings.skillsCatalogBudget,
		};

		const texts = resolveSectionTexts(inputs);
		const profile = target?.agentProfile;
		const customPrompt = String(profile?.systemPrompt ?? "").trim();
		const replaceWithCustom = customPrompt.length > 0 && profile?.promptMode === "replace";
		let promptTemplate = settings.promptTemplate;
		let promptOverrides = settings.promptOverrides;
		let promptDisabled: string[] = settings.promptDisabled ?? [];
		if (profile?.promptPreset) {
			let matched: ReturnType<typeof options.stateStore.getPresets>[number] | undefined;
			try {
				matched = options.stateStore.getPresets(options.clientId).find((p) => p.name === profile.promptPreset);
			} catch {}
			if (matched) {
				promptTemplate = typeof matched.promptTemplate === "string" ? matched.promptTemplate : "";
				promptOverrides = { ...(matched.promptOverrides ?? {}) };
				promptDisabled = Array.isArray(matched.promptDisabled) ? [...matched.promptDisabled] : [];
			}
		}
		const envOnly = target?.skipGlobalPrompt || replaceWithCustom;
		const renderedBody = envOnly
			? renderPromptTemplate("{{tools}}\n\n{{skills}}\n\n{{cwd}}", texts, undefined)
			: renderMainCompose(inputs, {
					promptTemplate,
					promptOverrides,
					promptDisabled,
					preset,
					disabledToolCount: effectiveDisabledAgentTools(settings).length,
					isLazy: lazyOn,
					hasSkills: effectiveSkills.length > 0,
					hasSkillsFullText: (settings.skillsFullText?.length ?? 0) > 0,
				});

		const rendered = replaceWithCustom
			? [customPrompt, renderedBody].filter((part) => typeof part === "string" && part.trim()).join("\n\n")
			: [renderedBody, customPrompt].filter((part) => typeof part === "string" && part.trim()).join("\n\n");

		const constraints = buildPlatformConstraints({
			remoteCwd: isRemoteWorkspaceUri(realCwd) ? realCwd : undefined,
			planMode: false,
			delegateMode: false,
			planPrompt: { mode: settings.planModePromptMode, custom: settings.planModePrompt },
		});
		if (!target?.skipGlobalPrompt && options.stateStore.dataDir) {
			const autoInjectBlock = getSharedMemoryService(options.stateStore.dataDir).buildAutoInjectBlockSync(realCwd);
			if (autoInjectBlock) constraints.push(autoInjectBlock);
		}
		const full = rendered ? appendConstraints(rendered, constraints) : (session.systemPrompt ?? "");

		return { texts, full: full || (customPrompt ?? ""), toolsSchema };
	} catch {
		return { full: "", texts: {}, toolsSchema: "" };
	}
}

function renderTurnPrompt(options: CoreSettingsAdapterOptions, input: PromptRenderInput): string | undefined {
	const settings = options.stateStore.getSettings(options.clientId);
	const botExecution = getBotExecution(input.clientId) ?? (input.botId ? getBotChatCapability(input.botId) : undefined);
	const isRemote = isRemoteWorkspaceUri(restoreWorkspaceUriFromSessionDir(input.cwd));
	const memoryAutoInject = options.stateStore.dataDir
		? getSharedMemoryService(options.stateStore.dataDir).getConfig().autoInject
		: false;
	if (!botExecution && !input.agentProfile && !lazyEffectiveOf(settings) && !isRemote && !memoryAutoInject)
		return undefined;
	const session = sessionOfConversation(options, input.conversationId);
	if (!session) return undefined;
	if (botExecution) {
		const selectedSections = resolveBotPromptSections(botExecution.bot);
		const effectiveCwd = botExecution.bot.cwd || input.cwd;
		const snapshot = computePromptSnapshot(options, session, {
			cwd: effectiveCwd,
			tools: input.tools,
			allowedSkills: botExecution.bot.skills,
		});
		const realCwd = restoreWorkspaceUriFromSessionDir(effectiveCwd);
		const formattedCwd = formatCwdForPrompt(realCwd);
		const constraints = [
			...buildPlatformConstraints({
				remoteCwd: isRemoteWorkspaceUri(realCwd) ? realCwd : undefined,
				planMode: false,
				delegateMode: false,
				planPrompt: { mode: settings.planModePromptMode, custom: settings.planModePrompt },
			}),

			...(selectedSections.includes("cwd") && formattedCwd
				? [`Bot configured project path (absolute): ${formattedCwd}`]
				: []),
		];
		const result = composeBotSystemPrompt({
			sectionTexts: snapshot.texts,
			promptOverrides: settings.promptOverrides,
			botSystemPrompt: botExecution.bot.systemPrompt,
			executionInstructions: botExecution.instructions,
			memoryBlock: botExecution.memoryBlock,
			constraints,
			selectedSections,
		});
		return result.full || undefined;
	}
	const snapshot = computePromptSnapshot(options, session, {
		cwd: input.cwd,
		tools: input.tools,
		...(input.agentProfile ? { agentProfile: input.agentProfile } : {}),
	});
	return snapshot.full.trim() === "" ? undefined : snapshot.full;
}

function sessionOfConversation(options: CoreSettingsAdapterOptions, conversationId: string): HostSession | undefined {
	try {
		const exact = options.getSessionOf?.(conversationId);
		if (exact) return exact as HostSession;
		if (options.getSessionOf) return undefined;
		return options.getSession() as HostSession;
	} catch {
		return undefined;
	}
}

export function createCoreSettingsHost(options: CoreSettingsAdapterOptions): SettingsHost & {
	applyCompactionOverrides: (targetSession?: unknown) => void;
	applySessionOverrides: (targetSession?: unknown) => void;
} {
	const resolveTargetSession = (targetSession?: unknown): any => {
		if (targetSession !== undefined) return targetSession;
		try {
			return options.getSession();
		} catch {
			return undefined;
		}
	};

	const applyRetry = (targetSession?: unknown): void => {
		try {
			const sess = resolveTargetSession(targetSession);
			const settings = options.stateStore.getSettings(options.clientId);
			const n = normalizeRetryMaxAttempts(settings.retryMaxAttempts);
			sess?.settingsManager?.applyOverrides?.({ retry: { maxRetries: n } });
		} catch {}
	};

	const applyQueue = (targetSession?: unknown): void => {
		try {
			const sess = resolveTargetSession(targetSession);
			if (sess) {
				const settings = options.stateStore.getSettings(options.clientId);
				applyQueueModesToSession(sess, settings);
			}
		} catch {}
	};

	const applyCompaction = (targetSession?: unknown): void => {
		try {
			const sess = resolveTargetSession(targetSession);
			if (sess) {
				const s = options.stateStore.getSettings(options.clientId);
				let reserve = DEFAULT_COMPACTION_RESERVE_TOKENS;
				try {
					const cw = contextWindowOf(sess);
					if (cw > 0) {
						const cap = effectiveSoftCap(s.softCapTokens, s.softCapByModel, modelKeyOf(sess));
						let keepRecent = 0;
						try {
							keepRecent = sess.settingsManager?.getCompactionKeepRecentTokens?.(sess.model) ?? 0;
						} catch {
							keepRecent = 0;
						}
						reserve = softCapReserveFor(cw, cap, keepRecent) ?? DEFAULT_COMPACTION_RESERVE_TOKENS;
					}
				} catch {}
				sess.settingsManager?.applyOverrides?.({ compaction: { reserveTokens: reserve } });
			}
		} catch {}
	};

	const compactionBoundaries = new WeakMap<object, number>();
	const applyCompactionBoundary = (targetSession?: unknown, keepRecentTokens?: number): void => {
		try {
			const sess = resolveTargetSession(targetSession) as
				{ model?: unknown; settingsManager?: Record<string, any> } | undefined;
			const manager = sess?.settingsManager;
			if (!sess || !manager?.applyOverrides) return;
			if (keepRecentTokens === undefined) {
				const previous = compactionBoundaries.get(sess);
				if (previous === undefined) return;
				compactionBoundaries.delete(sess);
				manager.applyOverrides({ compaction: { keepRecentTokens: previous } });
				return;
			}
			const requested = Math.max(0, Math.floor(keepRecentTokens));
			if (!compactionBoundaries.has(sess)) {
				const current = manager.getCompactionKeepRecentTokens?.(sess.model);
				if (typeof current === "number" && Number.isFinite(current)) compactionBoundaries.set(sess, current);
			}
			manager.applyOverrides({ compaction: { keepRecentTokens: requested } });
		} catch {}
	};

	const installCompactionPatch = (targetSession: unknown, hooks: CompactionPatchHooks): void => {
		try {
			installCompactionInstructions(targetSession, {
				...(hooks.takeProvidedSummary ? { takeProvidedSummary: hooks.takeProvidedSummary } : {}),
				...(hooks.isCheckpointPending ? { isCheckpointPending: hooks.isCheckpointPending } : {}),
				...(hooks.onAutoCompactionFailure ? { onAutoCompactionFailure: hooks.onAutoCompactionFailure } : {}),
			});
		} catch {}
	};

	const applyCodemode = (targetSession?: unknown): void => {
		try {
			const sess = resolveTargetSession(targetSession);
			if (sess) {
				const s = options.stateStore.getSettings(options.clientId);
				const mode = s.codemodeMode ?? "on";
				const inlineBudget = s.codemodeInlineBudget ?? 3000;
				sess.settingsManager?.applyOverrides?.({ codemode: { mode, inlineBudget } });
			}
		} catch {}
	};

	const applyToolPromptOverridesFor = (
		sess: unknown,
		settings: { toolPromptOverrides?: Record<string, any> },
	): void => {
		if (!sess) return;
		const sessionOverrides: Record<string, any> = {};
		for (const [k, v] of Object.entries(settings.toolPromptOverrides ?? {})) {
			sessionOverrides[k] = { ...v, promptGuidelines: [] };
		}
		applyToolPromptOverrides(sess as unknown as ToolPromptSessionLike, sessionOverrides);
	};

	const applyToolGating = (): void => {
		if (options.replayToolGating) {
			options.replayToolGating();
			applyToolPromptOverridesFor(options.getSession(), options.stateStore.getSettings(options.clientId));
			return;
		}
		try {
			const sess = options.getSession() as any;
			if (!sess) return;
			const settings = options.stateStore.getSettings(options.clientId);
			const targetPreset = settings.defaultAgentPreset ?? "standard";
			const disabled = new Set(effectiveDisabledAgentTools(settings));
			const lazyOn =
				settings.toolLazyLoading === true && normalizeLazyOnDemandList(settings.toolOnDemandTools).length > 0;
			let loadedNames: string[] = [];
			if (lazyOn) {
				const only = new Set(normalizeLazyOnDemandList(settings.toolOnDemandTools));
				const allTools = typeof sess.getAllTools === "function" ? sess.getAllTools().map((t: any) => t.name) : [];
				for (const name of lazyLoadingDisabledTools(allTools, [], undefined, only)) {
					disabled.add(name);
				}
			} else {
				disabled.add(LOAD_TOOLS_TOOL_NAME);
			}
			applyAgentToolsGating(sess, [...disabled], targetPreset, {
				forceActive: lazyOn && targetPreset !== "ask" ? [LOAD_TOOLS_TOOL_NAME, ...loadedNames] : [],
			});
			applyToolPromptOverridesFor(sess, settings);
		} catch {}
	};

	const applySessionOverrides = (targetSession?: unknown): void => {
		applyQueue(targetSession);
		applyRetry(targetSession);
		applyCompaction(targetSession);
		applyCodemode(targetSession);
		if (targetSession === undefined) applyToolGating();
	};

	return {
		clientId: options.clientId,
		stateStore: options.stateStore,
		emit: options.emit,
		flushSnapshot: () => options.flushSnapshot?.(),
		isDisposed: () => options.isDisposed(),
		getSession: () => options.getSession() as HostSession,
		getApprovalPolicy: () => options.getApprovalPolicy(),
		cwd: () => options.cwd,
		agentDir: () => options.agentDir,
		isStreaming: () => options.isStreaming(),

		reloadSession: async () => {
			const plugins = currentCorePluginsHandle();
			if (plugins) await plugins.reloadSession();
			applySessionOverrides();
		},
		applyRetryOverrides: applyRetry,
		applyQueueModes: applyQueue,
		applyCompactionOverrides: applyCompaction,
		installCompactionPatch,
		applyCompactionBoundary,
		applyCodemodeOverrides: applyCodemode,
		applySessionOverrides: applySessionOverrides,
		applyToolGating,
		onGoalModeDisabled: () => {},
		onSessionsFilterChanged: () => {},
		promptSnapshot: (sessionArg?: unknown, target?: PromptSnapshotTarget) =>
			computePromptSnapshot(options, sessionArg, target),
		getMarkerState: options.markers
			? () => ({
					disabledMarkers: [...options.markers!.current.disabledMarkers],
					markers: options.markers!.listForUi(),
				})
			: undefined,
		getLocale: () => options.stateStore.get(options.clientId).locale,

		getMcpServers: () => currentCorePluginsHandle()?.listMcpServers() ?? EMPTY_MCP,
	};
}
