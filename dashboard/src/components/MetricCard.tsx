export interface MetricCardProps {
  label: string;
  value: string;
  valueSuffix?: string;
  sub?: string;
  badge?: string;
  badgeVariant?: "success" | "warn";
  topRight?: string;
  progress?: number;
  progressNeutral?: boolean;
  accent?: boolean;
  subAccent?: boolean;
}

export function MetricCard({
  label,
  value,
  valueSuffix,
  sub,
  badge,
  badgeVariant = "success",
  topRight,
  progress,
  progressNeutral,
  accent,
  subAccent,
}: MetricCardProps) {
  return (
    <div className="vp-metric-card">
      <div className="vp-metric-card-top">
        <span className="vp-label">{label}</span>
        {badge ? (
          <span className={`vp-metric-badge ${badgeVariant === "warn" ? "is-warn" : ""}`}>
            {badge}
          </span>
        ) : topRight !== undefined ? (
          <span className="mono vp-metric-pct">{topRight}</span>
        ) : progress !== undefined ? (
          <span className="mono vp-metric-pct">{progress}%</span>
        ) : null}
      </div>

      <div className={`vp-metric-value ${accent ? "is-accent" : ""}`}>
        {value}
        {valueSuffix && <span className="vp-metric-suffix"> {valueSuffix}</span>}
      </div>

      {sub && (
        <div className={`vp-metric-sub ${subAccent ? "is-accent" : ""}`}>
          {sub}
        </div>
      )}

      {progress !== undefined && (
        <div className="progress-track">
          <div
            className={`progress-fill ${progressNeutral ? "neutral" : ""}`}
            style={{ width: `${Math.min(100, Math.max(0, progress))}%` }}
          />
        </div>
      )}
    </div>
  );
}
