import { useEffect, useId, useLayoutEffect, useMemo, useState, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import { appSend } from "../app-globals";
import { formatCostDisplay, useFormattedCost } from "../cost-format";
import { formatTokens } from "../format-tokens";
import { useT } from "../i18n";
import { useOverlayZIndex } from "../overlay-stack";
import type { EngineQuotaSnapshot } from "../types";
import { useFloatingPanel } from "../use-floating-panel";
import {
	maxOf,
	summarizeUsage,
	usageChart,
	USAGE_METRICS,
	type UsageChart,
	type UsageMetric,
	type UsageMode,
	type UsageSample,
} from "../usage-series";

const METRIC_LABEL = {
	cost: "usageMetricCost",
	input: "usageMetricInput",
	output: "usageMetricOutput",
	cacheRead: "usageMetricCacheRead",
	cacheWrite: "usageMetricCacheWrite",
	contextTokens: "usageMetricContext",
} as const satisfies Record<UsageMetric, string>;

const DEFAULT_METRICS: UsageMetric[] = ["cost", "input", "output", "contextTokens"];

function formatMetric(metric: UsageMetric, value: number): string {
	if (metric === "cost") {
		const parts = formatCostDisplay(value);
		return `${parts.symbol}${parts.value}`;
	}
	return formatTokens(value);
}

export function UsagePanel({
	samples,
	anchor,
	activeEngine,
	quota,
	onClose,
}: {
	samples: readonly UsageSample[];
	anchor: RefObject<HTMLElement | null>;
	activeEngine?: string;
	quota?: EngineQuotaSnapshot;
	onClose: () => void;
}) {
	const t = useT();
	const id = useId();
	const zIndex = useOverlayZIndex();
	const { panelRef, style, measure } = useFloatingPanel({ anchor, side: "top", align: "right", onClose });
	const [mode, setMode] = useState<UsageMode>("total");
	const [engine, setEngine] = useState("");
	const [metrics, setMetrics] = useState<UsageMetric[]>(DEFAULT_METRICS);

	useEffect(() => {
		if (!activeEngine) return;
		appSend({ type: "get_engine_quota", engine: activeEngine as never });
	}, [activeEngine]);

	useLayoutEffect(() => {
		measure();
	});

	const rows = useMemo(() => summarizeUsage(samples, mode), [samples, mode]);
	const engines = rows.map((row) => row.engine);
	const chart = useMemo(
		() => usageChart(samples, { mode, engines: engine ? [engine] : undefined, metrics }),
		[samples, mode, engine, metrics],
	);
	const totalCost = samples.length > 0 ? samples[samples.length - 1].cost : 0;
	const totalCostDisplay = useFormattedCost(totalCost);

	const toggleMetric = (metric: UsageMetric) =>
		setMetrics((prev) =>
			prev.includes(metric) ? (prev.length > 1 ? prev.filter((item) => item !== metric) : prev) : [...prev, metric],
		);

	return createPortal(
		<div
			ref={panelRef}
			id={id}
			style={{ ...style, zIndex } as CSSProperties}
			className="usage-panel"
			role="dialog"
			aria-labelledby={`${id}-title`}
		>
			<header className="usage-panel-header">
				<h3 id={`${id}-title`}>{t("usagePanelTitle")}</h3>
				<span className="usage-panel-total" title={t("cumulativeCost")}>
					{totalCostDisplay.symbol}
					{totalCostDisplay.value}
				</span>
			</header>
			<div className="usage-panel-modes" role="group" aria-label={t("usagePanelMode")}>
				<button type="button" aria-pressed={mode === "total"} onClick={() => setMode("total")}>
					{t("usageModeTotal")}
				</button>
				<button type="button" aria-pressed={mode === "delta"} onClick={() => setMode("delta")}>
					{t("usageModeDelta")}
				</button>
			</div>
			{activeEngine && (
				<div
					className="usage-quota-section"
					style={{
						padding: "8px 10px",
						borderRadius: 8,
						background: "var(--bg-elev2)",
						marginBottom: 8,
						fontSize: "var(--fs-11-5)",
						display: "flex",
						flexDirection: "column",
						gap: 4,
					}}
				>
					<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontWeight: 500 }}>
						<span>
							{t("usageQuotaTitle")} ({activeEngine})
						</span>
						<span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
							<span style={{ color: "var(--text-faint)", fontSize: "var(--fs-10-5)" }}>
								{quota?.status === "ok"
									? t("cliDiscoveryStatusOk")
									: quota?.status === "stale"
										? t("cliDiscoveryStatusStale")
										: quota?.status === "error"
											? t("cliDiscoveryStatusError")
											: t("usageQuotaUnsupported")}
							</span>
							<button
								type="button"
								className="btn sm"
								style={{ padding: "1px 6px", fontSize: "var(--fs-10-5)" }}
								onClick={() => appSend({ type: "get_engine_quota", engine: activeEngine as never, refresh: true })}
								title={t("refreshModels")}
							>
								↻
							</button>
						</span>
					</div>
					{quota && (quota.status === "ok" || quota.status === "stale") && (
						<>
							{(quota.pools ?? (quota.primary ? [quota.primary] : [])).map((pool) => (
								<div key={pool.label} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
									<span>
										{pool.label}
										{pool.windowLabel ? ` (${pool.windowLabel})` : ""}
									</span>
									<span>
										{pool.remainingPercent}%
										{pool.resetAt ? ` · ${t("usageQuotaResetAt")} ${new Date(pool.resetAt).toLocaleTimeString()}` : ""}
									</span>
								</div>
							))}
							{quota.credits && (
								<div style={{ display: "flex", justifyContent: "space-between", gap: 8, color: "var(--text-dim)" }}>
									<span>{t("usageExtraCredits")}</span>
									<span>
										{quota.credits.remaining ?? "—"}
										{quota.credits.unit ? ` ${quota.credits.unit}` : ""}
									</span>
								</div>
							)}
						</>
					)}
					{quota?.error ? <span style={{ color: "var(--red)" }}>{quota.error}</span> : null}
				</div>
			)}
			{engines.length > 1 ? (
				<div className="usage-panel-engines" role="group" aria-label={t("usagePanelEngine")}>
					<button type="button" aria-pressed={engine === ""} onClick={() => setEngine("")}>
						{t("usagePanelAllEngines")}
					</button>
					{engines.map((name) => (
						<button key={name} type="button" aria-pressed={engine === name} onClick={() => setEngine(name)}>
							{name}
						</button>
					))}
				</div>
			) : null}
			{samples.length === 0 ? (
				<p className="usage-panel-empty">{t("usagePanelEmpty")}</p>
			) : (
				<>
					<ul className="usage-panel-rows" aria-label={t("usagePanelByEngine")}>
						{rows.map((row) => (
							<li key={row.engine} data-engine={row.engine}>
								<span className="usage-row-engine">{row.engine}</span>
								<span className="usage-row-cost">{formatMetric("cost", row.cost)}</span>
								<span className="usage-row-detail">
									{`${t("usageMetricInput")} ${formatTokens(row.input)} · ${t("usageMetricOutput")} ${formatTokens(row.output)} · ${t("usageMetricCacheRead")} ${formatTokens(row.cacheRead)} · ${t("usageMetricContext")} ${formatTokens(row.contextTokens)}`}
								</span>
								<span className="usage-row-samples">{t("usageSamplesCount", { count: row.samples })}</span>
							</li>
						))}
					</ul>
					<div className="usage-panel-metrics" role="group" aria-label={t("usagePanelMetrics")}>
						{USAGE_METRICS.map((metric) => (
							<button
								key={metric}
								type="button"
								data-metric={metric}
								aria-pressed={metrics.includes(metric)}
								onClick={() => toggleMetric(metric)}
							>
								<span className="usage-metric-dot" aria-hidden="true" />
								{t(METRIC_LABEL[metric])}
							</button>
						))}
					</div>
					<UsageCurve chart={chart} />
					<p className="usage-panel-note">{t("usagePanelNormalized")}</p>
				</>
			)}
		</div>,
		document.body,
	);
}

const CHART_WIDTH = 300;
const CHART_HEIGHT = 96;
const CHART_PAD_TOP = 6;
const CHART_PAD_BOTTOM = 12;

function UsageCurve({ chart }: { chart: UsageChart }) {
	const t = useT();
	const [hover, setHover] = useState<number | null>(null);
	const count = chart.count;
	const maxByMetric = new Map(chart.series.map((line) => [line.metric, maxOf(line.values)]));
	const x = (index: number) => (count <= 1 ? CHART_WIDTH / 2 : (index / (count - 1)) * CHART_WIDTH);
	const y = (value: number, max: number) =>
		CHART_HEIGHT - CHART_PAD_BOTTOM - (max > 0 ? (value / max) * (CHART_HEIGHT - CHART_PAD_BOTTOM - CHART_PAD_TOP) : 0);
	const at = hover !== null && hover >= 0 && hover < count ? hover : null;
	const timeLabel = (t0: number) => new Date(t0).toLocaleTimeString();

	return (
		<div className="usage-chart">
			<svg
				viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
				role="img"
				aria-label={t("usagePanelChart")}
				onMouseMove={(event) => {
					const rect = event.currentTarget.getBoundingClientRect();
					if (rect.width <= 0 || count <= 0) return;
					const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
					setHover(Math.round(ratio * (count - 1)));
				}}
				onMouseLeave={() => setHover(null)}
			>
				<line
					className="usage-chart-axis"
					x1={0}
					y1={CHART_HEIGHT - CHART_PAD_BOTTOM}
					x2={CHART_WIDTH}
					y2={CHART_HEIGHT - CHART_PAD_BOTTOM}
				/>
				{chart.series.map((line) => {
					const max = maxByMetric.get(line.metric) ?? 0;

					if (count === 1)
						return (
							<circle key={line.metric} data-metric={line.metric} cx={x(0)} cy={y(line.values[0] ?? 0, max)} r={2} />
						);
					const points = line.values.map((value, index) => `${x(index)},${y(value, max)}`).join(" ");
					return <polyline key={line.metric} data-metric={line.metric} points={points} />;
				})}
				{at !== null ? (
					<line
						className="usage-chart-hover"
						x1={x(at)}
						y1={CHART_PAD_TOP}
						x2={x(at)}
						y2={CHART_HEIGHT - CHART_PAD_BOTTOM}
					/>
				) : null}
			</svg>
			{at !== null ? (
				<div className="usage-chart-tip" style={{ left: `${Math.min(92, Math.max(8, (x(at) / CHART_WIDTH) * 100))}%` }}>
					<span className="usage-chart-tip-time">{timeLabel(chart.times[at])}</span>
					{chart.series.map((line) => (
						<span key={line.metric} data-metric={line.metric}>
							{t(METRIC_LABEL[line.metric])} {formatMetric(line.metric, line.values[at] ?? 0)}
						</span>
					))}
				</div>
			) : null}
		</div>
	);
}
