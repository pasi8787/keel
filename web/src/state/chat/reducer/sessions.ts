import type { ElsewhereRunning } from "../../../../../shared/protocol-conversations.js";
import type { SessionRow } from "../../../../../shared/session.js";
import { writeCachedProjects } from "../project-removal";
import { normalizeSessionPathKey } from "../session-cache";
import type { Action, ChatState } from "../types";

export function reduceSessions(state: ChatState, action: Action): ChatState | undefined {
	switch (action.type) {
		case "view_changed": {
			if (action.activeKey) {
				return { ...state, activeSessionKey: action.activeKey };
			}

			if (!action.shared && !state.state?.sharedConversation) {
				return { ...state, activeSessionKey: undefined };
			}
			return state;
		}

		case "session_rows": {
			const projectKey = normalizeSessionPathKey(action.project) || action.project;
			return {
				...state,
				sessionRows: {
					...state.sessionRows,
					[projectKey]: {
						rows: action.rows,
						...(action.hasMore ? { hasMore: true } : {}),
						...(action.requestId ? { requestId: action.requestId } : {}),
					},
				},
				elsewhere: elsewhereFromRows(action.rows),
			};
		}
		case "trashed_sessions": {
			return { ...state, trashedSessions: action.items };
		}
		case "optimistic_delete_session": {
			const target = normalizeSessionPathKey(action.path);
			if (!target) return state;

			let nextSessionRows = state.sessionRows;
			if (state.sessionRows) {
				let changed = false;
				const updated: NonNullable<ChatState["sessionRows"]> = {};
				for (const [projKey, frame] of Object.entries(state.sessionRows)) {
					const rows = frame.rows.filter(
						(row) =>
							normalizeSessionPathKey(row.address ?? "") !== target && row.key.id.trim().toLowerCase() !== target,
					);
					if (rows.length !== frame.rows.length) {
						changed = true;
						updated[projKey] = { ...frame, rows };
					} else {
						updated[projKey] = frame;
					}
				}
				if (changed) nextSessionRows = updated;
			}
			return state.sessionRows && nextSessionRows !== state.sessionRows
				? { ...state, sessionRows: nextSessionRows }
				: state;
		}
		case "optimistic_delete_project_sessions": {
			const normTarget = normalizeSessionPathKey(action.cwd);
			if (!normTarget) return state;
			return state.sessionRows
				? { ...state, sessionRows: { ...state.sessionRows, [normTarget]: { rows: [] } } }
				: state;
		}
		case "projects": {
			writeCachedProjects(action.projects);
			return { ...state, projects: action.projects };
		}
		case "session_search_result":
			return { ...state, sessionSearch: action.result };
		default:
			return undefined;
	}
}

function elsewhereFromRows(rows: readonly SessionRow[]): ElsewhereRunning[] {
	const out: ElsewhereRunning[] = [];
	for (const row of rows) {
		const activity = row.activity ?? {};
		const owner = activity.elsewhere;
		if (!owner) continue;
		out.push({
			engine: row.key.engine,
			...(row.badges?.channel ? { channel: row.badges.channel } : {}),
			title: row.displayName || row.title || "",
			cwd: row.project ?? "",
			isStreaming: Boolean(activity.streaming),
			...(row.address ? { sessionFile: row.address } : {}),
			owner,
			convId: row.key.id,
			sessionId: row.key.id,
			...(activity.question !== undefined
				? { hasQuestion: true, ...(activity.question ? { questionTitle: activity.question } : {}) }
				: {}),
			...(activity.elsewhereOffline ? { ownerOffline: true } : {}),
			...((row.lineage?.depth ?? 0) > 0 ? { isSubagent: true } : {}),
			...(row.lineage?.parent?.id ? { parentId: row.lineage.parent.id } : {}),
			...(row.lineage?.parent ? { parentSessionKey: row.lineage.parent } : {}),
		});
	}
	return out;
}
