import { formatPrettyAmount, formatPrettyUsd, type VaultSummary } from "../lib/vault.js";
import { Badge } from "./Badge.js";
import { DiamondIcon, LockIcon, ShieldCheckIcon } from "./Icons.js";
import { MetricCard } from "./MetricCard.js";
import { StatusDot } from "./StatusDot.js";

export function VaultDashboardHero({
  summary,
  demo = false,
}: {
  summary: VaultSummary | null;
  demo?: boolean;
}) {
  const tvl = summary ? BigInt(summary.total_assets) : 0n;
  const totalShares = summary ? BigInt(summary.total_shares) : 0n;
  const idle = summary ? BigInt(summary.idle_assets) : 0n;
  const deployed = summary ? BigInt(summary.deployed_assets) : 0n;
  const dailyMoved = summary ? BigInt(summary.daily_moved) : 0n;
  const dailyCap = summary ? BigInt(summary.policy.daily_cap) : 1n;

  const totalCapital = idle + deployed;
  const idlePct =
    totalCapital > 0n ? ((Number(idle) / Number(totalCapital)) * 100).toFixed(1) : "100.0";
  const deployedPctNum =
    totalCapital > 0n ? Math.min(100, Number(((Number(deployed) / Number(totalCapital)) * 100).toFixed(1))) : 0;
  const capPct =
    dailyCap > 0n ? Math.min(100, Math.round((Number(dailyMoved) / Number(dailyCap)) * 100)) : 0;

  const activeCount = summary?.active_positions?.length ?? (deployed > 0n ? 1 : 0);
  const primaryVenue =
    summary?.active_positions?.[0]?.venue && summary?.active_positions?.[0]?.chain_badge
      ? `${summary.active_positions[0].chain_badge === "ARBITRUM ONE" ? "Arbitrum" : "Base"} ${summary.active_positions[0].venue}`
      : activeCount > 1
      ? `${activeCount} Concurrent Venues`
      : deployed > 0n
      ? "Arbitrum Morpho Blue"
      : "No Active Route";

  const timelockHours = summary?.timelock_duration_ms
    ? Math.round(summary.timelock_duration_ms / 3_600_000)
    : null;
  const timelockLabel = timelockHours !== null ? `${timelockHours}h Timelock` : "Timelock: —";

  return (
    <section className="vp-hero-wrap">
      <div className="vp-hero-top">
        <div>
          <div className="vp-hero-eyebrow">
            <StatusDot variant={summary?.paused ? "warn" : "live"} />
            <span className="vp-label">Deterministic Cross-Chain Engine</span>
          </div>
          <h1 className="vp-hero-h1">
            Autonomous Stablecoin Yield,
            <br />
            Governed by On-Chain Policy
          </h1>
          <p className="vp-hero-sub">
            Single-asset NEP-141 vault with policy-bounded execution and timelocked governance.
          </p>
        </div>

        <div className="vp-hero-pills">
          <Badge>
            <LockIcon width={12} height={12} />
            <span>{timelockLabel}</span>
          </Badge>
          <Badge>
            <ShieldCheckIcon width={12} height={12} />
            <span>MPC Custody (Pending)</span>
          </Badge>
          <Badge variant="success">
            <DiamondIcon width={12} height={12} />
            <span>Virtual Share Offsets</span>
          </Badge>
        </div>
      </div>

      <div className="vp-metrics-grid">
        <MetricCard
          label="Total Vault TVL"
          value={summary ? formatPrettyUsd(tvl) : "—"}
          sub={summary ? `${formatPrettyAmount(totalShares, 6, 0)} VP-USDC Shares` : "—"}
        />

        <MetricCard
          label="Net Terminal APY"
          value={demo ? "14.20%" : "—"}
          badge={demo ? "Simulated" : undefined}
          badgeVariant={demo ? "warn" : "success"}
          sub={demo ? "Modeled preview rate" : "Verified yield feed pending (PR 6)"}
          accent={demo}
        />

        <MetricCard
          label="Idle Liquidity"
          value={summary ? formatPrettyUsd(idle) : "—"}
          topRight={`${idlePct}%`}
          sub="Available before queue"
          subAccent
        />

        <MetricCard
          label="Cross-Chain Deployed"
          value={summary ? formatPrettyUsd(deployed) : "—"}
          sub={primaryVenue}
          progress={deployedPctNum}
        />

        <MetricCard
          label="Today's UTC Cap"
          value={summary ? formatPrettyUsd(dailyMoved, 6, 0) : "—"}
          valueSuffix={summary ? `/ ${formatPrettyUsd(dailyCap, 6, 0)}` : undefined}
          progress={capPct}
          progressNeutral
        />
      </div>
    </section>
  );
}
