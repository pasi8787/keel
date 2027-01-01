import type { ReactNode } from "react";
import type { Translate } from "./i18n";
import type { UiApprovalHit } from "./types";
import { findDangerousBashSegments } from "../../shared/bash-danger-segments.js";

// 片段计算已上收到 shared/（server 侧单测也要用）：这里只保留 React 渲染，并原样再导出。
export { findDangerousBashSegments } from "../../shared/bash-danger-segments.js";
export type { DangerousSegment } from "../../shared/bash-danger-segments.js";

export function renderHighlightedCommand(command: string, t: Translate, hits?: UiApprovalHit[]): ReactNode {
	const segments = findDangerousBashSegments(command, hits);
	if (segments.length === 0) return command;

	const parts: ReactNode[] = [];
	let lastIndex = 0;
	segments.forEach((seg, i) => {
		if (seg.start > lastIndex) {
			parts.push(command.slice(lastIndex, seg.start));
		}
		const highlightedText = command.slice(seg.start, seg.end);
		parts.push(
			<mark key={i} className="bash-danger-hit" title={seg.label ?? t("bashDangerSegment")}>
				{highlightedText}
			</mark>,
		);
		lastIndex = seg.end;
	});
	if (lastIndex < command.length) {
		parts.push(command.slice(lastIndex));
	}
	return <>{parts}</>;
}
