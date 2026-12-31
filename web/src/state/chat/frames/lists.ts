import type { FrameHandlerMap } from "./types";
import type { ServerMessage } from "../../../types";
import { CANVAS_LIST_EVENT } from "../../../canvas-mentions";
import { reconcileRemovedProjects } from ".././project-removal";
export const listsFrames: FrameHandlerMap = {
	view_changed: (ctx, msg) => {
		ctx.dispatch({ type: "view_changed", ...(msg.activeKey ? { activeKey: msg.activeKey } : {}) });
	},

	session_rows: (ctx, msg) => {
		ctx.dispatch({
			type: "session_rows",
			project: msg.project,
			rows: msg.rows,
			...(msg.hasMore ? { hasMore: true } : {}),
			...("requestId" in msg && typeof msg.requestId === "string" ? { requestId: msg.requestId } : {}),
		});
	},
	projects: (ctx, msg) => {
		const { dispatch } = ctx;
		reconcileRemovedProjects(msg.projects);
		dispatch({ type: "projects", projects: msg.projects });
	},
	sandbox_diff: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "sandbox_diff", diff: msg.diff });
	},
	files: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "files", files: msg });
	},
	canvas_list_result: (ctx, msg) => {
		window.dispatchEvent(new CustomEvent(CANVAS_LIST_EVENT, { detail: msg }));
	},
	file_upload_result: (ctx, msg) => {
		window.dispatchEvent(new CustomEvent("pi:file-upload-result", { detail: msg }));
	},
	file_write_result: (ctx, msg) => {
		window.dispatchEvent(new CustomEvent("pi:file-write-result", { detail: msg }));
	},
	file_changed: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "file_changed", path: msg.path });
	},
	file_content: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "file_content", content: msg });
	},
	scm_data: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "scm_data", data: msg });
	},
	search_files_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "file_search_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				results: msg.results,
				truncated: msg.truncated,
			},
		});
	},
	session_search_results: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "session_search_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				results: msg.results,
			},
		});
	},
	scm_changed: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "scm_changed" });
	},
	path_completions: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "path_completions", completions: msg.completions });
	},
	project_scripts: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "project_scripts",
			cwd: msg.cwd,
			scripts: msg.scripts,
			...(msg.packageManager ? { packageManager: msg.packageManager } : {}),
			...(msg.extraCommands ? { extraCommands: msg.extraCommands } : {}),
		});
	},
	scheduler_tasks: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "scheduler_tasks", tasks: msg.tasks });
	},
	trashed_sessions: (ctx, msg) => {
		ctx.dispatch({ type: "trashed_sessions", items: msg.items });
	},
};
