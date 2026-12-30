import { isBlankSessionRow, sessionKeyId } from "../../../../shared/session";
import { buildConversationRows, groupConversations, type ConvRowItem } from "../../conv-groups";
import { conversationOrder, conversationOrderScope, type ConversationOrderTarget } from "../../conversation-order";
import { nativeCliRowState } from "../../native-cli";
import { SessionIdentityIndex, sessionLookupKeys } from "../../session-identity";
import type { ProjectSummary, SessionRow } from "../../types";
import { normalizeSessionPathKey } from "../../use-chat";
import { SESSION_ROWS_DEFAULT } from "./model";
import {
	rowAddress,
	rowFamilyId,
	rowId,
	rowIsSubagent,
	rowParentFamilyId,
	rowProbeOf as rowProbe,
} from "./session-row-view";

export type RowConv = SessionRow;

function sameProject(a: string, b: string): boolean {
	return normalizeSessionPathKey(a) === normalizeSessionPathKey(b);
}

export interface HistoryRunningInfo {
	conv: RowConv;
	isStreaming: boolean;

	completionPending: boolean;
	hasQuestion: boolean;
	hasError: boolean;
	error?: string;
}

export type ProjectBlockDraft =
	{ kind: "conversation"; target: SessionRow; rows: ConvRowItem[] } | { kind: "session"; target: SessionRow };

export type ProjectTreeBlock = ProjectBlockDraft & { key: number; hasResidentDescendant?: boolean };

export interface ProjectTreeEntry {
	serverHasMore: boolean;
	p: ProjectSummary;
	pNorm: string;
	active: boolean;
	isCollapsed: boolean;
	isLoadingSessions: boolean;
	pRunningRows: ConvRowItem[];
	idleSessions: SessionRow[];
	orderedBlocks: ProjectTreeBlock[];
	maxVisible: number;
	idleQuota: number;
	hasMore: boolean;
	actuallyRunningCount: number;
	unreadCount: number;
}

type UnreadProbe = { id?: string; sessionId?: string; sessionFile?: string; path?: string };
type CheckUnread = (keys: UnreadProbe) => boolean;

function scopeFamilyIdOf(list: SessionRow[], scopeId: string): string {
	const scopeRow = list.find((row) => rowId(row) === scopeId || rowFamilyId(row) === scopeId);
	return scopeRow ? rowFamilyId(scopeRow) : scopeId;
}

function isSubagentInScope(
	byFamilyId: Map<string, SessionRow>,
	c: SessionRow,
	scopeFamilyId: string,
	includeSelf: boolean,
): boolean {
	const selfFamilyId = rowFamilyId(c);
	if (selfFamilyId === scopeFamilyId) return includeSelf && rowIsSubagent(byFamilyId.get(scopeFamilyId) ?? c);
	let cur: SessionRow | undefined = c;
	const seen = new Set<string>();
	for (;;) {
		const parentFamilyId = rowParentFamilyId(cur);
		if (!parentFamilyId) return false;
		if (parentFamilyId === scopeFamilyId) return true;
		if (seen.has(parentFamilyId)) return false;
		seen.add(parentFamilyId);
		cur = byFamilyId.get(parentFamilyId);
		if (!cur) return false;
	}
}

/** 与服务端 dismissFinishedSubagents 同一判定：非运行后代、非当前会话、且没有仍在运行的子代理后代（容器保留）。 */
export function finishedSubagentCountFor(list: SessionRow[], activeConversationId: string, scopeId?: string): number {
	const byFamilyId = new Map(list.map((c) => [rowFamilyId(c), c]));
	const scopeFamilyId = scopeId ? scopeFamilyIdOf(list, scopeId) : undefined;
	const hasRunningChild = (row: SessionRow): boolean =>
		list.some(
			(other) =>
				other.activity.streaming &&
				rowId(other) !== rowId(row) &&
				isSubagentInScope(byFamilyId, other, rowFamilyId(row), false),
		);
	return list.filter((c) => {
		if (!rowIsSubagent(c) || c.activity.streaming || rowId(c) === activeConversationId) return false;
		if (scopeFamilyId !== undefined && !isSubagentInScope(byFamilyId, c, scopeFamilyId, true)) return false;
		return !hasRunningChild(c);
	}).length;
}

export function countScopeSubagents(list: SessionRow[], scopeId?: string): number {
	if (!scopeId) return list.filter((c) => rowIsSubagent(c)).length;
	const byFamilyId = new Map(list.map((c) => [rowFamilyId(c), c]));
	const scopeFamilyId = scopeFamilyIdOf(list, scopeId);
	return list.filter((c) => rowIsSubagent(c) && isSubagentInScope(byFamilyId, c, scopeFamilyId, true)).length;
}

export function countRunningSubagentDescendants(list: SessionRow[], scopeId?: string): number {
	if (!scopeId) return 0;
	const byFamilyId = new Map(list.map((c) => [rowFamilyId(c), c]));
	const scopeFamilyId = scopeFamilyIdOf(list, scopeId);
	return list.filter(
		(c) => rowIsSubagent(c) && c.activity.streaming === true && isSubagentInScope(byFamilyId, c, scopeFamilyId, false),
	).length;
}

export function buildRunningInfoBySession(runningAll: RowConv[]): SessionIdentityIndex<HistoryRunningInfo> {
	const byFamilyId = new Map<string, RowConv>();
	const kids = new Map<string, RowConv[]>();
	for (const c of runningAll) byFamilyId.set(rowFamilyId(c), c);
	for (const c of runningAll) {
		const parentFamilyId = rowParentFamilyId(c);
		if (parentFamilyId && byFamilyId.has(parentFamilyId)) {
			const arr = kids.get(parentFamilyId) ?? [];
			arr.push(c);
			kids.set(parentFamilyId, arr);
		}
	}

	const getDescendants = (id: string): RowConv[] => {
		const res: RowConv[] = [];
		const queue = [...(kids.get(id) ?? [])];
		const visited = new Set<string>();
		while (queue.length > 0) {
			const item = queue.shift()!;
			const familyId = rowFamilyId(item);
			if (visited.has(familyId)) continue;
			visited.add(familyId);
			res.push(item);
			const sub = kids.get(familyId);
			if (sub) queue.push(...sub);
		}
		return res;
	};

	const index = new SessionIdentityIndex<HistoryRunningInfo>();

	for (const c of runningAll) {
		const descendants = getDescendants(rowFamilyId(c));

		const hasStreaming = descendants.some((d) => d.activity.streaming === true);
		const hasPending = descendants.some((d) => d.activity.pending === true);
		const hasQuestion = descendants.some((d) => d.activity.question !== undefined);
		const hasError = descendants.some((d) => Boolean(d.badges?.error));

		const isStreaming = Boolean(c.activity.streaming || hasStreaming);
		const completionPending = Boolean(c.activity.pending || hasPending);
		const question = Boolean(c.activity.question !== undefined || hasQuestion);
		const err = Boolean(c.badges?.error || hasError);

		const info: HistoryRunningInfo = {
			conv: c,
			isStreaming,
			completionPending,
			hasQuestion: question,
			hasError: err,
			error: c.badges?.error,
		};
		index.add(rowProbe(c), info, sessionLookupKeys(rowProbe(c)));
	}

	return index;
}

export interface ProjectRowSource {
	p: ProjectSummary;
	pNorm: string;

	pConvsAll: RowConv[];

	pRawSessions: SessionRow[];
	orderScope: string;
	collapsedSubagents: Set<string>;
}

export interface ProjectRowSets {
	openRowConvs: RowConv[];
	pRunningRows: ConvRowItem[];
	idleSessions: SessionRow[];
}

export function visibleHistoryBlocks(
	blocks: ProjectTreeBlock[],
	topVisible: ReadonlySet<SessionRow>,
): ProjectTreeBlock[] {
	const included = new Set<ProjectTreeBlock>();
	const familyToBlock = new Map<string, ProjectTreeBlock>();
	const familiesOf = (block: ProjectTreeBlock): string[] =>
		block.kind === "conversation" ? block.rows.map((row) => rowFamilyId(row.c)) : [rowFamilyId(block.target)];
	const parentFamilyOf = (block: ProjectTreeBlock): string | undefined => {
		const target = block.kind === "conversation" ? block.rows[0]?.c : block.target;
		if (!target) return undefined;
		return block.kind === "conversation"
			? rowParentFamilyId(target)
			: target.lineage?.parent
				? sessionKeyId(target.lineage.parent)
				: undefined;
	};
	for (const block of blocks) {
		for (const familyId of familiesOf(block)) {
			if (!familyToBlock.has(familyId)) familyToBlock.set(familyId, block);
		}
	}
	const includeWithAncestors = (block: ProjectTreeBlock) => {
		let current: ProjectTreeBlock | undefined = block;
		const seen = new Set<ProjectTreeBlock>();
		while (current && !seen.has(current)) {
			seen.add(current);
			included.add(current);
			const parentFamilyId = parentFamilyOf(current);
			current = parentFamilyId ? familyToBlock.get(parentFamilyId) : undefined;
		}
	};

	for (const block of blocks) {
		if (block.kind === "conversation" || block.hasResidentDescendant) includeWithAncestors(block);
		else if (!block.target.lineage?.parent && topVisible.has(block.target)) includeWithAncestors(block);
	}

	for (const block of blocks) {
		if (block.kind !== "session" || !block.target.lineage?.parent) continue;
		const parentBlock = familyToBlock.get(sessionKeyId(block.target.lineage.parent));
		if (parentBlock && included.has(parentBlock)) includeWithAncestors(block);
	}
	return blocks.filter((block) => included.has(block));
}

function nestSubagentBlocks(blocks: ProjectTreeBlock[], collapsed?: Set<string>): ProjectTreeBlock[] {
	const index = new Map<string, number[]>();
	const add = (key: string, idx: number) => {
		const list = index.get(key);
		if (list) list.push(idx);
		else index.set(key, [idx]);
	};
	const keysOf = (row: SessionRow): string[] => {
		const keys = [rowFamilyId(row), row.key.id, rowId(row)];
		if (row.address) keys.push(row.address);
		return keys;
	};
	for (let i = 0; i < blocks.length; i++) {
		const b = blocks[i];
		const keys = new Set<string>();
		if (b.kind === "conversation") {
			for (const row of b.rows || []) {
				if (!row) continue;
				for (const k of keysOf(row.c)) keys.add(k);
			}
		} else {
			for (const k of keysOf(b.target)) keys.add(k);
		}
		for (const k of keys) add(k, i);
	}
	const parent = new Array<number>(blocks.length).fill(-1);
	const orphan = new Set<number>();
	for (let i = 0; i < blocks.length; i++) {
		const b = blocks[i];
		const pid =
			b.kind === "conversation"
				? b.rows?.[0]
					? rowParentFamilyId(b.rows[0].c)
					: undefined
				: (() => {
						const parent = b.target.lineage?.parent;
						return parent ? sessionKeyId(parent) : undefined;
					})();
		if (!pid) continue;
		const candidates = index.get(pid);
		if (!candidates) {
			orphan.add(i);
			continue;
		}
		const p = candidates.find((j) => j !== i);
		if (p === undefined) continue;
		parent[i] = p;
		if (b.kind === "conversation" && b.rows[0] && !b.rows[0].depth) {
			b.rows[0].depth = 1 + (blocks[p].target.lineage?.depth ?? 0);
		}
	}

	for (let i = 0; i < blocks.length; i++) {
		let p = parent[i];
		let steps = 0;
		while (p >= 0 && steps < blocks.length) {
			if (p === i) {
				parent[i] = -1;
				break;
			}
			p = parent[p];
			steps++;
		}
	}
	const children = new Map<number, number[]>();
	for (let i = 0; i < blocks.length; i++) {
		const p = parent[i];
		if (p >= 0) {
			const list = children.get(p);
			if (list) list.push(i);
			else children.set(p, [i]);
		}
	}
	const orphanQueue = [...orphan];
	for (let cursor = 0; cursor < orphanQueue.length; cursor++) {
		for (const child of children.get(orphanQueue[cursor]) ?? []) {
			if (orphan.has(child)) continue;
			orphan.add(child);
			orphanQueue.push(child);
		}
	}

	for (let i = 0; i < blocks.length; i++) {
		const block = blocks[i];
		const kids = children.get(i);
		if (!kids?.length || block.kind !== "conversation") continue;
		const row = block.rows[0];
		if (!row) continue;
		const descendants: number[] = [];
		const queue = [...kids];
		const visited = new Set<number>();
		for (let cursor = 0; cursor < queue.length; cursor++) {
			const child = queue[cursor];
			if (visited.has(child)) continue;
			visited.add(child);
			descendants.push(child);
			queue.push(...(children.get(child) ?? []));
		}
		row.hasKids = true;
		row.descendantCount = Math.max(row.descendantCount, descendants.length);
		row.isCollapsed = Boolean(
			collapsed?.has?.(rowFamilyId(row.c)) || collapsed?.has?.(rowId(row.c)) || collapsed?.has?.(row.c.key.id),
		);
		row.hasStreaming =
			row.hasStreaming || descendants.some((child) => blocks[child].target.activity.streaming === true);
		row.hasError = row.hasError || descendants.some((child) => Boolean(blocks[child].target.badges?.error));
		row.hasQuestion =
			row.hasQuestion || descendants.some((child) => blocks[child].target.activity.question !== undefined);
	}

	for (let i = 0; i < blocks.length; i++) {
		if (blocks[i].kind !== "conversation" || orphan.has(i)) continue;
		for (let p = parent[i]; p >= 0 && !blocks[p].hasResidentDescendant; p = parent[p]) {
			blocks[p].hasResidentDescendant = true;
		}
	}
	const out: ProjectTreeBlock[] = [];
	const seen = new Set<number>();
	const blocked = new Set<number>();
	const mark = (i: number) => {
		if (blocked.has(i)) return;
		blocked.add(i);
		for (const child of children.get(i) ?? []) mark(child);
	};
	const emit = (i: number) => {
		if (seen.has(i) || blocked.has(i)) return;
		seen.add(i);
		const b = blocks[i];
		out.push(b);
		const kids = children.get(i);
		if (!kids) return;
		const isCollapsed = Boolean(
			collapsed?.has?.(b.kind === "conversation" ? rowFamilyId(b.target) : sessionKeyId(b.target.key)) ||
			collapsed?.has?.(b.kind === "conversation" ? rowId(b.target) : b.target.key.id) ||
			collapsed?.has?.(b.target.key.id),
		);
		if (isCollapsed) for (const child of kids) mark(child);
		else for (const child of kids) emit(child);
	};
	for (let i = 0; i < blocks.length; i++) if (parent[i] < 0 && !orphan.has(i)) emit(i);
	for (let i = 0; i < blocks.length; i++) if (!seen.has(i) && !blocked.has(i) && !orphan.has(i)) emit(i);
	return out;
}

function orderTargetOfRow(row: SessionRow): ConversationOrderTarget {
	return isBlankSessionRow(row) && !row.lineage?.parent ? { ...row, family: -1 } : row;
}

export function resolveProjectRows(source: ProjectRowSource): ProjectRowSets {
	const orderedConvs = conversationOrder.sort(source.orderScope, source.pConvsAll, orderTargetOfRow, false);
	const openRowConvs = orderedConvs;
	const pRunningRows = buildConversationRows(openRowConvs, source.collapsedSubagents);

	const sessionByIdentity = new SessionIdentityIndex<SessionRow>();
	for (const session of source.pRawSessions) sessionByIdentity.add(rowProbe(session), session);
	for (const row of pRunningRows) {
		const matched = sessionByIdentity.get(rowProbe(row.c));
		if (!matched) continue;
		row.matchedModified = matched.modified;
	}

	const idleSessions = conversationOrder.sort(
		source.orderScope,
		source.pRawSessions.filter((s) => sameProject(s.project, source.p.path)),
		(session) => session,
		false,
	);

	return { openRowConvs, pRunningRows, idleSessions };
}

export function buildProjectBlocks(
	rows: ConvRowItem[],
	idleSessions: SessionRow[],
	orderScope: string,
	collapsedSubagents?: Set<string>,
): ProjectTreeBlock[] {
	const drafts: ProjectBlockDraft[] = [];
	for (const row of rows) {
		const previous = drafts.at(-1);
		if (row.depth > 0 && previous?.kind === "conversation") previous.rows.push(row);
		else drafts.push({ kind: "conversation", target: row.c, rows: [row] });
	}
	for (const session of idleSessions) drafts.push({ kind: "session", target: session });
	return nestSubagentBlocks(
		conversationOrder
			.sort(orderScope, drafts, (block) => orderTargetOfRow(block.target), false)
			.map((block) => ({ ...block, key: conversationOrder.key(orderScope, block.target) })),
		collapsedSubagents,
	);
}

export function countProjectActivity(input: {
	rows: ConvRowItem[];
	pConvsAll: RowConv[];
	openRowConvs: RowConv[];
	idleSessions: SessionRow[];
	checkUnread: CheckUnread;
}): { actuallyRunning: number; unread: number } {
	const isConvRunning = (c: RowConv) =>
		c.activity.streaming === true ||
		c.activity.question !== undefined ||
		c.activity.pending === true ||
		Boolean(c.badges?.nativeCliLive && nativeCliRowState(c.badges.nativeCliLive, c.badges.error) === "busy");
	const actuallyRunning = input.pConvsAll.filter(isConvRunning).length;
	const activeRunningKeys = new SessionIdentityIndex<true>();
	for (const c of input.pConvsAll) {
		if (c.activity.streaming || c.activity.pending) activeRunningKeys.add(rowProbe(c), true);
	}
	const unreadRunning = input.openRowConvs.filter(
		(c) => !c.activity.streaming && !c.activity.pending && input.checkUnread(rowProbe(c)),
	).length;
	const unreadHistory = input.idleSessions.filter(
		(s) => !activeRunningKeys.has(rowProbe(s)) && input.checkUnread(rowProbe(s)),
	).length;
	return { actuallyRunning, unread: unreadRunning + unreadHistory };
}

export function buildProjectTreeModel({
	effectiveProjects,
	currentCwd,
	runningAll,
	expandedProjects,
	projectSessions,
	sessions,
	loadingProjects,
	activeConversationId,
	collapsedSubagents,
	checkUnread,
	projectVisibleCounts,
	projectSessionsHasMore,
	ready,
}: {
	effectiveProjects: ProjectSummary[];
	currentCwd: string;
	runningAll: RowConv[];
	expandedProjects: Set<string>;
	projectSessions?: Record<string, SessionRow[]>;
	sessions: SessionRow[];
	loadingProjects: ReadonlySet<string>;
	activeConversationId: string;
	collapsedSubagents: Set<string>;
	checkUnread: CheckUnread;
	projectVisibleCounts: Record<string, number>;
	projectSessionsHasMore?: Record<string, boolean>;
	ready: boolean;
}): ProjectTreeEntry[] {
	const curNorm = normalizeSessionPathKey(currentCwd);
	const convsByProject = new Map<string, RowConv[]>();
	for (const group of groupConversations(runningAll, currentCwd, activeConversationId)) {
		const key = normalizeSessionPathKey(group.cwd);
		const prev = convsByProject.get(key);
		convsByProject.set(key, prev ? [...prev, ...group.convs] : group.convs);
	}

	return effectiveProjects.map((p) => {
		const pNorm = normalizeSessionPathKey(p.path);
		const active = pNorm === curNorm;
		const isCollapsed = !expandedProjects.has(pNorm);
		const pStateSessions = projectSessions?.[pNorm];

		const pRawSessions = pStateSessions ?? (active ? sessions : []);
		const source: ProjectRowSource = {
			p,
			pNorm,
			pConvsAll: convsByProject.get(pNorm) ?? [],
			pRawSessions,
			orderScope: conversationOrderScope("all", p.path),
			collapsedSubagents,
		};

		conversationOrder.observe(
			source.orderScope,
			[...source.pConvsAll, ...pRawSessions],
			Boolean(ready && (!projectSessions || pNorm in projectSessions)),
		);

		const { openRowConvs, pRunningRows, idleSessions } = resolveProjectRows(source);
		const { actuallyRunning, unread } = countProjectActivity({
			rows: pRunningRows,
			pConvsAll: source.pConvsAll,
			openRowConvs,
			idleSessions,
			checkUnread,
		});
		const serverHasMore = Boolean(projectSessionsHasMore?.[pNorm]);
		const maxVisible = projectVisibleCounts[pNorm] ?? SESSION_ROWS_DEFAULT;
		const persistedRunningRoots = pRunningRows.filter((r) => r.depth === 0 && !isBlankSessionRow(r.c)).length;
		const idleQuota = Math.max(0, maxVisible - persistedRunningRoots);

		return {
			serverHasMore,
			p,
			pNorm,
			active,
			isCollapsed,
			isLoadingSessions: pStateSessions === undefined && loadingProjects.has(pNorm) && pRawSessions.length === 0,
			pRunningRows,
			idleSessions,
			orderedBlocks: buildProjectBlocks(pRunningRows, idleSessions, source.orderScope, collapsedSubagents),
			maxVisible,
			idleQuota,
			hasMore: !isCollapsed && (idleSessions.filter((s) => !s.lineage?.parent).length > idleQuota || serverHasMore),
			actuallyRunningCount: actuallyRunning,
			unreadCount: unread,
		};
	});
}

export interface ProjectTreeFilterInput {
	projectTreeModel: ProjectTreeEntry[];
	envFilter: "all" | "local" | "remote";
	filterText: string;
	parseProjectEnv: (path: string, name: string) => { isRemote: boolean; label: string };
	projectDisplayName: (p: ProjectSummary) => string;
	renameOverrides: Record<string, string>;
	displayName: (s: SessionRow) => string;
}

export function filterProjectTreeViews({
	projectTreeModel,
	envFilter,
	filterText,
	parseProjectEnv,
	projectDisplayName,
	renameOverrides,
	displayName,
}: ProjectTreeFilterInput): (ProjectTreeEntry | null)[] {
	const q = filterText.trim().toLowerCase();
	return projectTreeModel.map((m) => {
		const rawName = projectDisplayName(m.p);
		const envInfo = parseProjectEnv(m.p.path, rawName);
		if (envFilter === "local" && envInfo.isRemote) return null;
		if (envFilter === "remote" && !envInfo.isRemote) return null;
		const visibleIdle = new Set<SessionRow>([
			...m.idleSessions.filter((s) => !s.lineage?.parent).slice(0, m.idleQuota),
			...m.idleSessions.filter((s) => s.pinned),
		]);
		const visibleModel: ProjectTreeEntry = {
			...m,

			orderedBlocks: visibleHistoryBlocks(m.orderedBlocks, visibleIdle),
		};
		if (!q) return visibleModel;
		const name = rawName.toLowerCase();
		if (name.includes(q) || envInfo.label.toLowerCase().includes(q) || m.p.path.toLowerCase().includes(q)) {
			return visibleModel;
		}
		const runRows = m.pRunningRows.filter((r) => (r.c.title ?? "").toLowerCase().includes(q));
		const idle = m.idleSessions.filter((s) =>
			(renameOverrides[rowAddress(s)] ?? displayName(s)).toLowerCase().includes(q),
		);
		if (runRows.length === 0 && idle.length === 0) return null;
		const matchingIds = new Set(runRows.map((row) => rowId(row.c)));
		const matchingIdle = new Set(idle.slice(0, 50));
		const orderedBlocks = m.orderedBlocks
			.map((block) => {
				if (block.kind === "session") return matchingIdle.has(block.target) ? block : null;
				const rows = block.rows.filter((row) => matchingIds.has(rowId(row.c)));
				return rows.length > 0 ? { ...block, rows } : null;
			})
			.filter((block) => block !== null);
		return {
			...m,
			isCollapsed: false,
			pRunningRows: runRows,
			idleSessions: idle,
			orderedBlocks,
			maxVisible: 50,
			idleQuota: 50,
			hasMore: false,
		};
	});
}
