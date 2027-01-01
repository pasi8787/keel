/**
 * Bash 危险命令高亮片段（纯函数，浏览器与 Node 双侧共用）。
 *
 * 从 `web/src/bash-danger.tsx` 上收到这里：server 侧审批规则单测要断言「审批命中的 span 与前端
 * 高亮片段一一对应」，不能让 server 去 import web（见 dependency-boundaries.test.ts）。
 * React 渲染（`renderHighlightedCommand`）留在 web，本文件只算索引区间与标签。
 */
import { DEFAULT_APPROVAL_RULES } from "./approval-default-rules.js";
import { expandBashCommandSpan } from "./bash-command-span.js";
import type { UiApprovalHit } from "./protocol-questions.js";

export interface DangerousSegment {
	start: number;
	end: number;
	label?: string;
}

/** 未带审批命中时（历史消息、只回放命令文本）按默认规则兜底高亮。 */
const FALLBACK_RULES = DEFAULT_APPROVAL_RULES.filter(
	(r) =>
		r.enabled && r.field === "command" && r.match === "regex" && r.tools.some((t) => t.trim().toLowerCase() === "bash"),
);

function mergeSegments(segments: DangerousSegment[]): DangerousSegment[] {
	if (segments.length <= 1) return segments;
	const sorted = [...segments].sort((a, b) => a.start - b.start);
	const merged: DangerousSegment[] = [sorted[0]];
	for (let i = 1; i < sorted.length; i++) {
		const cur = sorted[i];
		const last = merged[merged.length - 1];
		if (cur.start <= last.end) {
			last.end = Math.max(last.end, cur.end);
			if (cur.label && (!last.label || !last.label.includes(cur.label))) {
				last.label = last.label ? `${last.label} / ${cur.label}` : cur.label;
			}
		} else {
			merged.push(cur);
		}
	}
	return merged;
}

export function findDangerousBashSegments(command: string, hits?: UiApprovalHit[]): DangerousSegment[] {
	if (!command || typeof command !== "string") return [];

	if (hits && hits.length > 0) {
		const segments: DangerousSegment[] = [];
		for (const h of hits) {
			if (h.field === "command" && h.length > 0) {
				const start = Math.max(0, h.index);
				const end = Math.min(command.length, start + h.length);
				if (end > start) {
					segments.push({ start, end, label: h.label });
				}
			}
		}
		if (segments.length > 0) {
			return mergeSegments(segments);
		}
	}

	const found: DangerousSegment[] = [];
	for (const rule of FALLBACK_RULES) {
		let re: RegExp;
		try {
			re = new RegExp(rule.value, "gi");
		} catch {
			continue;
		}
		for (const m of command.matchAll(re)) {
			const start = m.index ?? 0;
			if (m[0].length > 0) {
				const span = expandBashCommandSpan(command, start, start + m[0].length);
				found.push({
					start: span.index,
					end: span.index + span.length,
					label: span.prefixOnly ? `${rule.label}（仅命中前缀）` : rule.label,
				});
			}
		}
	}
	return mergeSegments(found);
}
