import { useId, useLayoutEffect, useMemo, useState, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import { buildConversationAnalysis, type AnalysisStep, type AnalysisTurn } from "../conversation-analysis";
import { formatCostDisplay } from "../cost-format";
import { formatTokens } from "../format-tokens";
import { useT } from "../i18n";
import { useOverlayZIndex } from "../overlay-stack";
import { formatDuration } from "../tool-time";
import { useFloatingPanel } from "../use-floating-panel";
import type { UiMessage } from "../types";

type TimelineScope = "turn" | "all";

export function AnalysisPanel({
	messages,
	firstTokenAt,
	partialHistory,
	anchor,
	onClose,
}: {
	messages: readonly UiMessage[];
	firstTokenAt: Readonly<Record<string, number>>;
	partialHistory?: boolean;
	anchor: RefObject<HTMLElement | null>;
	onClose: () => void;
}) {
	const t = useT();
	const id = useId();
	const zIndex = useOverlayZIndex();
	const { panelRef, style, measure } = useFloatingPanel({ anchor, side: "top", align: "right", onClose });
	const [scope, setScope] = useState<TimelineScope>("turn");
	const analysis = useMemo(
		() => buildConversationAnalysis(messages, { firstTokenAt, complete: !partialHistory }),
		[messages, firstTokenAt, partialHistory],
	);
	const { totals, turns, toolStats, nestedToolStats, slowest, cumulativeCost } = analysis;
	const hasTurns = turns.length > 0;
	const anyEstimatedTtft = turns.some((turn) => turn.ttftMs !== null && turn.ttftEstimated);

	useLayoutEffect(() => {
		measure();
	});

	const costText = (value: number) => {
		const parts = formatCostDisplay(value);
		return `${parts.symbol}${parts.value}`;
	};
	const rateText = (value: number | null) => (value === null ? "—" : `${(value * 100).toFixed(1)}%`);
	const speedText = (value: number | null) => (value === null ? "—" : `${value.toFixed(1)} tok/s`);
	const ttftText = (value: number | null) => (value === null ? "—" : formatDuration(value) || "0ms");

	return createPortal(
		<div
			ref={panelRef}
			id={id}
			style={{ ...style, zIndex } as CSSProperties}
			className="analysis-panel"
			role="dialog"
			aria-labelledby={`${id}-title`}
		>
			<header className="analysis-panel-header">
				<h3 id={`${id}-title`}>{t("analysisPanelTitle")}</h3>
				<span className="analysis-panel-span">{totals.totalMs > 0 ? formatDuration(totals.totalMs) : "—"}</span>
			</header>
			{!hasTurns ? (
				<p className="analysis-panel-empty">{t("analysisPanelEmpty")}</p>
			) : (
				<>
					<ul className="analysis-tiles" aria-label={t("analysisSummary")}>
						<Tile label={t("analysisActive")} value={formatDuration(totals.activeMs) || "—"} tone="active" />
						<Tile label={t("analysisIdle")} value={formatDuration(totals.idleMs) || "—"} tone="idle" />
						<Tile label={t("analysisModelTime")} value={formatDuration(totals.modelMs) || "—"} tone="model" />
						<Tile label={t("analysisToolTime")} value={formatDuration(totals.toolMs) || "—"} tone="tool" />
						<Tile label={t("usageMetricCost")} value={costText(totals.cost)} tone="cost" />
						<Tile label={t("cacheHit")} value={rateText(totals.cacheHitRate)} tone="cache" />
						<Tile label={t("analysisSpeed")} value={speedText(totals.speed)} tone="speed" />
						<Tile label={t("analysisFirstToken")} value={ttftText(totals.medianTtftMs)} tone="ttft" />
					</ul>

					<section className="analysis-section">
						<div className="analysis-section-head">
							<h4>{t("analysisTimelineTitle")}</h4>
							<div className="analysis-scope" role="group" aria-label={t("analysisTimelineScope")}>
								<button type="button" aria-pressed={scope === "turn"} onClick={() => setScope("turn")}>
									{t("analysisScopeTurn")}
								</button>
								<button type="button" aria-pressed={scope === "all"} onClick={() => setScope("all")}>
									{t("analysisScopeAll")}
								</button>
							</div>
						</div>
						<TurnTimeline analysis={analysis} scope={scope} />
						<ul className="analysis-legend">
							<li data-kind="prompt">{t("analysisLegendPrompt")}</li>
							<li data-kind="model">{t("analysisLegendModel")}</li>
							<li data-kind="tool">{t("analysisLegendTool")}</li>
							<li data-kind="idle">{t("analysisLegendIdle")}</li>
						</ul>
					</section>

					<section className="analysis-section">
						<div className="analysis-section-head">
							<h4>{t("analysisMetricsTitle")}</h4>
						</div>
						<MetricChart
							title={t("analysisMetricCost")}
							kind="bar"
							metric="cost"
							points={turns.map((turn) => ({ t: turn.startedAt, value: turn.cost }))}
							format={costText}
							note={t("analysisCumulativeNote", { value: costText(cumulativeCost[cumulativeCost.length - 1] ?? 0) })}
						/>
						<MetricChart
							title={t("analysisMetricCache")}
							kind="line"
							metric="cache"
							points={turns.map((turn) => ({
								t: turn.startedAt,
								value: turn.cacheHitRate === null ? null : turn.cacheHitRate * 100,
							}))}
							format={(value) => `${value.toFixed(1)}%`}
							suffix="%"
						/>
						<MetricChart
							title={t("analysisMetricSpeed")}
							kind="line"
							metric="speed"
							points={turns.map((turn) => ({ t: turn.startedAt, value: turn.speed }))}
							format={(value) => `${value.toFixed(1)} tok/s`}
							suffix="tok/s"
						/>
						<MetricChart
							title={t("analysisMetricTtft")}
							kind="line"
							metric="ttft"
							points={turns.map((turn) => ({ t: turn.startedAt, value: turn.ttftMs }))}
							format={(value) => formatDuration(value) || "0ms"}
							note={anyEstimatedTtft ? t("analysisTtftEstimatedNote") : undefined}
						/>
						<MetricChart
							title={t("analysisMetricContext")}
							kind="line"
							metric="context"
							points={turns.map((turn) => ({ t: turn.startedAt, value: turn.contextTokens }))}
							format={(value) => formatTokens(value)}
						/>
					</section>

					<section className="analysis-section">
						<div className="analysis-section-head">
							<h4>{t("analysisToolStatsTitle")}</h4>
						</div>
						{toolStats.length === 0 ? (
							<p className="analysis-note">{t("analysisToolStatsEmpty")}</p>
						) : (
							<ToolTable rows={toolStats} />
						)}
						{nestedToolStats.length > 0 ? (
							<>
								<h5 className="analysis-subhead">{t("analysisNestedTitle")}</h5>
								<ToolTable rows={nestedToolStats} />
							</>
						) : null}
					</section>

					{slowest.length > 0 ? (
						<section className="analysis-section">
							<div className="analysis-section-head">
								<h4>{t("analysisSlowestTitle")}</h4>
							</div>
							<ul className="analysis-slowest">
								{slowest.map((step) => (
									<li key={step.id}>
										<span className="analysis-slowest-name">
											{t(step.kind === "tool" ? "analysisLegendTool" : "analysisLegendModel")}
											{step.name ? ` · ${step.name}` : ""}
										</span>
										<span className="analysis-slowest-duration">{formatDuration(step.durationMs)}</span>
									</li>
								))}
							</ul>
						</section>
					) : null}
					<p className="analysis-panel-note">{partialHistory ? t("analysisPanelPartial") : t("analysisPanelLocal")}</p>
				</>
			)}
		</div>,
		document.body,
	);
}

function Tile({ label, value, tone }: { label: string; value: string; tone: string }) {
	return (
		<li className="analysis-tile" data-tone={tone}>
			<span className="analysis-tile-value">{value}</span>
			<span className="analysis-tile-label">{label}</span>
		</li>
	);
}

function TurnTimeline({
	analysis,
	scope,
}: {
	analysis: ReturnType<typeof buildConversationAnalysis>;
	scope: TimelineScope;
}) {
	const t = useT();
	const [hover, setHover] = useState<AnalysisStep | null>(null);
	const globalSpan = Math.max(1, (analysis.totals.endedAt ?? 0) - (analysis.totals.startedAt ?? 0));
	const globalStart = analysis.totals.startedAt ?? 0;

	return (
		<div className="analysis-timeline">
			{analysis.turns.map((turn, index) => (
				<TurnRow
					key={turn.index}
					turn={turn}
					cost={analysis.cumulativeCost[index] ?? 0}
					scope={scope}
					globalStart={globalStart}
					globalSpan={globalSpan}
					onHover={setHover}
				/>
			))}
			<p className="analysis-readout" aria-live="polite">
				{hover ? (
					<>
						<span className="analysis-readout-name">
							{t(
								hover.kind === "tool"
									? "analysisLegendTool"
									: hover.kind === "model"
										? "analysisLegendModel"
										: "analysisLegendPrompt",
							)}
							{hover.name && hover.kind !== "prompt" ? ` · ${hover.name}` : ""}
						</span>
						<span className="analysis-readout-value">
							{formatDuration(hover.durationMs) || "0ms"}
							{hover.estimated ? ` ${t("analysisEstimated")}` : ""}
							{hover.cost > 0 ? ` · ${formatCostDisplay(hover.cost).symbol}${formatCostDisplay(hover.cost).value}` : ""}
							{hover.tokens
								? ` · ${t("usageMetricInput")} ${formatTokens(hover.tokens.input + hover.tokens.cacheRead + hover.tokens.cacheWrite)} · ${t("usageMetricOutput")} ${formatTokens(hover.tokens.output)}`
								: ""}
						</span>
					</>
				) : (
					<span className="analysis-readout-hint">{t("analysisTimelineHint")}</span>
				)}
			</p>
		</div>
	);
}

function TurnRow({
	turn,
	cost,
	scope,
	globalStart,
	globalSpan,
	onHover,
}: {
	turn: AnalysisTurn;
	cost: number;
	scope: TimelineScope;
	globalStart: number;
	globalSpan: number;
	onHover: (step: AnalysisStep | null) => void;
}) {
	const t = useT();
	const span = scope === "turn" ? Math.max(1, turn.durationMs) : globalSpan;
	const origin = scope === "turn" ? turn.startedAt : globalStart;
	const bits = [
		t("analysisTurnLabel", { index: turn.index }),
		formatDuration(turn.durationMs) || "0ms",
		formatCostDisplay(cost).symbol + formatCostDisplay(cost).value,
	];
	if (turn.toolCount > 0) bits.push(t("analysisTurnTools", { count: turn.toolCount }));
	if (turn.errorCount > 0) bits.push(t("analysisTurnErrors", { count: turn.errorCount }));

	return (
		<div className="analysis-turn" data-scope={scope}>
			<div className="analysis-turn-head">
				<span className="analysis-turn-prompt" title={turn.prompt || undefined}>
					{turn.prompt || t("analysisTurnLabel", { index: turn.index })}
				</span>
				<span className="analysis-turn-meta">{bits.join(" · ")}</span>
			</div>
			<div className="analysis-track">
				{turn.steps.map((step) => {
					const left = ((step.start - origin) / span) * 100;
					const width = (Math.max(step.durationMs, span * 0.002) / span) * 100;
					return (
						<span
							key={step.id}
							className="analysis-seg"
							data-kind={step.kind}
							data-error={step.isError ? "true" : undefined}
							style={{
								left: `${Math.max(0, Math.min(100, left))}%`,
								width: `${Math.max(0.2, Math.min(100, width))}%`,
							}}
							title={`${step.name || step.kind} · ${formatDuration(step.durationMs) || "0ms"}`}
							onMouseEnter={() => onHover(step)}
							onMouseLeave={() => onHover(null)}
						/>
					);
				})}
			</div>
		</div>
	);
}

function ToolTable({ rows }: { rows: ReturnType<typeof buildConversationAnalysis>["toolStats"] }) {
	const t = useT();
	return (
		<table className="analysis-tools">
			<thead>
				<tr>
					<th scope="col">{t("analysisToolColName")}</th>
					<th scope="col">{t("analysisToolColCount")}</th>
					<th scope="col">{t("analysisToolColTotal")}</th>
					<th scope="col">{t("analysisToolColAvg")}</th>
					<th scope="col">{t("analysisToolColMax")}</th>
				</tr>
			</thead>
			<tbody>
				{rows.map((row) => (
					<tr key={row.name} data-tool={row.name}>
						<th scope="row">
							<span className="analysis-tool-name">{row.name}</span>
							<span className="analysis-tool-bar" style={{ width: `${Math.max(2, row.share * 100)}%` }} />
						</th>
						<td>
							{row.count}
							{row.errorCount > 0 ? (
								<span className="analysis-tool-error" title={t("analysisToolColErrors")}>
									{` ×${row.errorCount}`}
								</span>
							) : null}
						</td>
						<td>{formatDuration(row.totalMs) || "0ms"}</td>
						<td>{formatDuration(row.avgMs) || "0ms"}</td>
						<td>{formatDuration(row.maxMs) || "0ms"}</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

interface ChartPoint {
	t: number;
	value: number | null;
}

const CHART_W = 300;
const CHART_H = 46;
const CHART_PAD = 4;

function MetricChart({
	title,
	kind,
	metric,
	points,
	format,
	suffix,
	note,
}: {
	title: string;
	kind: "bar" | "line";
	metric: string;
	points: readonly ChartPoint[];
	format: (value: number) => string;
	suffix?: string;
	note?: string;
}) {
	const t = useT();
	const [hover, setHover] = useState<number | null>(null);
	const values = points.map((point) => point.value).filter((value): value is number => value !== null);
	const max = values.length > 0 ? Math.max(...values) : 0;
	const hasData = values.length > 0 && max > 0;
	const t0 = points[0]?.t ?? 0;
	const t1 = points[points.length - 1]?.t ?? 0;
	const x = (index: number) => {
		if (points.length <= 1) return CHART_W / 2;
		const point = points[index]!;
		if (t1 > t0) return ((point.t - t0) / (t1 - t0)) * CHART_W;
		return (index / (points.length - 1)) * CHART_W;
	};
	const y = (value: number) => CHART_H - CHART_PAD - (max > 0 ? (value / max) * (CHART_H - CHART_PAD * 2) : 0);
	const runs = lineRuns(points, x, y);
	const at = hover !== null && hover >= 0 && hover < points.length ? hover : null;
	const hoverValue = at !== null ? points[at]?.value : null;

	return (
		<div className="analysis-chart" data-metric={metric}>
			<div className="analysis-chart-head">
				<span className="analysis-chart-title">{title}</span>
				<span className="analysis-chart-stat">
					{note ?? (hasData && values.length > 0 ? `${t("analysisChartMax")} ${format(max)}` : t("analysisNoData"))}
				</span>
			</div>
			<svg
				viewBox={`0 0 ${CHART_W} ${CHART_H}`}
				role="img"
				aria-label={title}
				onMouseMove={(event) => {
					const rect = event.currentTarget.getBoundingClientRect();
					if (rect.width <= 0 || points.length === 0) return;
					const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
					const stamp = t0 + ratio * Math.max(0, t1 - t0);
					let best = 0;
					let bestGap = Number.POSITIVE_INFINITY;
					for (let i = 0; i < points.length; i += 1) {
						const gap = Math.abs(points[i]!.t - stamp);
						if (gap < bestGap) {
							bestGap = gap;
							best = i;
						}
					}
					setHover(best);
				}}
				onMouseLeave={() => setHover(null)}
			>
				<line className="analysis-chart-axis" x1={0} y1={CHART_H - CHART_PAD} x2={CHART_W} y2={CHART_H - CHART_PAD} />
				{hasData && kind === "bar"
					? points.map((point, index) =>
							point.value === null || point.value <= 0 ? null : (
								<rect
									key={index}
									className="analysis-chart-bar"
									data-active={at === index ? "true" : undefined}
									x={x(index) - Math.max(1.5, CHART_W / Math.max(6, points.length) / 3)}
									y={y(point.value)}
									width={Math.max(3, CHART_W / Math.max(6, points.length) / 1.5)}
									height={Math.max(0.5, CHART_H - CHART_PAD - y(point.value))}
								/>
							),
						)
					: null}
				{hasData && kind === "line"
					? runs.map((run, index) =>
							run.length === 1 ? (
								<circle key={index} className="analysis-chart-dot" cx={run[0]!.x} cy={run[0]!.y} r={1.6} />
							) : (
								<polyline
									key={index}
									className="analysis-chart-line"
									points={run.map((point) => `${point.x},${point.y}`).join(" ")}
								/>
							),
						)
					: null}
				{at !== null ? (
					<line className="analysis-chart-hover" x1={x(at)} y1={0} x2={x(at)} y2={CHART_H - CHART_PAD} />
				) : null}
			</svg>
			{at !== null ? (
				<div className="analysis-chart-tip">
					<span className="analysis-chart-tip-turn">{t("analysisTurnLabel", { index: at + 1 })}</span>
					<span>
						{hoverValue === null || hoverValue === undefined
							? t("analysisNoData")
							: `${format(hoverValue)}${suffix && !format(hoverValue).includes(suffix) ? ` ${suffix}` : ""}`}
					</span>
				</div>
			) : null}
		</div>
	);
}

function lineRuns(
	points: readonly ChartPoint[],
	x: (index: number) => number,
	y: (value: number) => number,
): Array<Array<{ x: number; y: number }>> {
	const runs: Array<Array<{ x: number; y: number }>> = [];
	let current: Array<{ x: number; y: number }> = [];
	for (let index = 0; index < points.length; index += 1) {
		const value = points[index]?.value;
		if (value === null || value === undefined) {
			if (current.length > 0) runs.push(current);
			current = [];
			continue;
		}
		current.push({ x: x(index), y: y(value) });
	}
	if (current.length > 0) runs.push(current);
	return runs;
}
