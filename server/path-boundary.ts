export * from "./core/runtime/path-boundary.js";
// 隐式审批根（`os.tmpdir()`）单源在 `tool-guards.ts`：经本桥暴露给 `server/keel-engine/**`
// （那边不许直接 import `server/core/runtime/*`）。
export { implicitApprovalRoots } from "./core/runtime/tool-guards.js";
