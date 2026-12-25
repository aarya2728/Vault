import { useState, useEffect, useCallback } from "react";
import {
  fetchOneClickStatus,
  formatPrettyAmount,
  type OneClickStatus,
  type Position,
  type VaultSummary,
  config,
} from "../lib/vault.js";
import { DEMO_POSITIONS, DEMO_MPC_ADDRESS } from "../lib/demo.js";
import { Badge } from "./Badge.js";
import { CheckIcon, CopyIcon, LockIcon, RouteIcon } from "./Icons.js";
import { StatusDot } from "./StatusDot.js";

const STATUS_POLL_MS = 15_000;

interface ActiveMoveCardProps {
  summary: VaultSummary;
  onRefresh?: () => void;
  onOpenMpcTab?: () => void;
  demo?: boolean;
}

type PipelineStepStatus = "done" | "active" | "pending";

export function ActiveMoveCard({
  summary,
  onRefresh,
  onOpenMpcTab,
  demo = false,
}: ActiveMoveCardProps) {
  const activePositions: Position[] =
    summary.active_positions && summary.active_positions.length > 0
      ? summary.active_positions
      : demo
      ? DEMO_POSITIONS
      : summary.pending_move
      ? [
          {
            id: summary.pending_move.id,
            amount: summary.pending_move.amount,
            destination_asset: summary.pending_move.destination_asset,
            venue: summary.pending_move.destination_asset.includes("base")
              ? "Aave v3"
              : "Morpho Blue",
            chain_badge: summary.pending_move.destination_asset.includes("base")
              ? "BASE L2"
              : "ARBITRUM ONE",
            deposit_address: summary.pending_move.deposit_address,
            recipient_evm_address: summary.mpc_derived_address ?? DEMO_MPC_ADDRESS,
            min_out: summary.pending_move.min_out,
            opened_at_ms: summary.pending_move.opened_at_ms,
            status: summary.pending_move.status,
          },
        ]
      : [];

  const primaryPos = activePositions[0] ?? null;
  const [oneClickStatus, setOneClickStatus] = useState<OneClickStatus | null>(null);
  const [copiedMpc, setCopiedMpc] = useState(false);

  const pollStatus = useCallback(async (address: string) => {
    try {
      const res = await fetchOneClickStatus(address);
      setOneClickStatus(res);
    } catch {
      // Keep card clean; full error inspection lives on MPC Custody tab
    }
  }, []);

  const depositAddress = primaryPos?.deposit_address ?? null;
  const terminalStatus =
    oneClickStatus?.status === "SUCCESS" ||
    oneClickStatus?.status === "REFUNDED" ||
    oneClickStatus?.status === "FAILED";

  useEffect(() => {
    if (demo || !depositAddress) return;
    void pollStatus(depositAddress);
    if (terminalStatus) return;
    const timer = window.setInterval(() => void pollStatus(depositAddress), STATUS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [demo, depositAddress, terminalStatus, pollStatus]);

  useEffect(() => {
    if (!demo && terminalStatus) onRefresh?.();
  }, [demo, terminalStatus, onRefresh]);

  const mpcAddress =
    primaryPos?.recipient_evm_address ?? summary.mpc_derived_address ?? DEMO_MPC_ADDRESS;

  function copyMpc() {
    void navigator.clipboard.writeText(mpcAddress);
    setCopiedMpc(true);
    window.setTimeout(() => setCopiedMpc(false), 1800);
  }

  const venueTitle = primaryPos
    ? `${primaryPos.chain_badge === "BASE L2" ? "Base" : "Arbitrum"} ${primaryPos.venue}`
    : "No Active Venue";

  const isSettled = !demo && oneClickStatus?.status === "SUCCESS";

  const steps: { id: number; title: string; detail: string; status: PipelineStepStatus; label: string }[] = [
    {
      id: 1,
      title: "Outbound Intent Broadcast",
      detail: demo ? "Simulated preview · Block #1294821" : primaryPos ? `Position #${primaryPos.id} opened` : "No active outbound move",
      status: primaryPos ? "done" : "pending",
      label: primaryPos ? "Done" : "Idle",
    },
    {
      id: 2,
      title: "1Click Solver Route Lock",
      detail: demo ? "Simulated quote · 0.04% spread" : primaryPos ? `Deposit ${primaryPos.deposit_address.slice(0, 12)}…` : "Awaiting quote",
      status: primaryPos ? "done" : "pending",
      label: primaryPos ? "Done" : "Pending",
    },
    {
      id: 3,
      title: `${primaryPos?.venue ?? "Target Venue"} Supply`,
      detail: demo ? "Simulated preview · Arbitrum L2" : oneClickStatus ? `1Click status: ${oneClickStatus.status}` : "Destination verification pending (PR 6)",
      status: isSettled ? "done" : primaryPos ? "active" : "pending",
      label: isSettled ? "Done" : primaryPos ? "Active" : "Pending",
    },
    {
      id: 4,
      title: "On-Chain Ledger Settlement",
      detail: "Attributed settlement pending (PR 2B)",
      status: isSettled ? "active" : "pending",
      label: isSettled ? "Ready" : "Pending",
    },
  ];

  return (
    <section className="vp-card vp-card-flush">
      <header className="vp-card-header">
        <div className="vp-card-title-row">
          <RouteIcon width={16} height={16} style={{ color: "var(--muted)" }} />
          <span>Active Strategy &amp; Intent Pipeline</span>
        </div>
        <button
          type="button"
          style={{ background: "none", border: "none", padding: 0, cursor: onOpenMpcTab ? "pointer" : "default" }}
          onClick={onOpenMpcTab}
          title="Open MPC Custody tab"
        >
          <Badge variant={demo ? "warn" : primaryPos ? "success" : "default"}>
            <StatusDot variant={demo ? "warn" : primaryPos ? "live" : "pending"} />
            <span>{demo ? "Preview Route" : primaryPos ? "Open Position" : "Idle"}</span>
          </Badge>
        </button>
      </header>

      <div className="vp-card-body" style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
        <div className="vp-inset-panel">
          <div className="vp-label" style={{ marginBottom: "8px" }}>
            Execution Route
          </div>
          <div className="vp-route-pills">
            {["NEAR", "1Click Solver", venueTitle].map((hop, i) => (
              <div key={hop} style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                <span className={`vp-route-node ${i === 2 && primaryPos ? "is-emerald" : ""}`}>
                  {hop}
                </span>
                {i < 2 && <span style={{ color: "#525252", fontSize: "13px" }}>→</span>}
              </div>
            ))}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "7px", marginTop: "8px" }}>
            <StatusDot variant={isSettled ? "live" : primaryPos ? "active" : "pending"} />
            <span
              style={{
                fontSize: "12px",
                color: isSettled ? "var(--accent)" : primaryPos ? "var(--blue)" : "var(--muted)",
              }}
            >
              {isSettled ? "Filled (Awaiting Settlement)" : primaryPos ? (demo ? "Simulated Fill Preview" : "Processing Fill") : "Monitoring Spreads"}
            </span>
          </div>

          <div className="vp-split-metrics">
            <div>
              <div style={{ fontSize: "11px", color: "var(--muted)", marginBottom: "3px" }}>
                Active Allocation
              </div>
              <div style={{ fontSize: "17px", fontWeight: 600 }}>
                {primaryPos
                  ? formatPrettyAmount(primaryPos.amount)
                  : formatPrettyAmount(summary.deployed_assets)}{" "}
                <span style={{ fontSize: "13px", fontWeight: 400, color: "var(--muted)" }}>
                  {config.tokenSymbol}
                </span>
              </div>
            </div>
            <div style={{ textAlign: "right" }}>
              <div style={{ fontSize: "11px", color: "var(--muted)", marginBottom: "3px" }}>
                Target Venue APY
              </div>
              <div
                style={{
                  fontSize: "17px",
                  fontWeight: 600,
                  color: demo ? "var(--accent)" : "var(--text-secondary)",
                }}
              >
                {demo ? "14.20%" : "—"}{" "}
                <span style={{ fontSize: "12px", fontWeight: 400, color: "var(--muted)" }}>
                  {demo ? "Est." : "PR 6"}
                </span>
              </div>
            </div>
          </div>
        </div>

        <div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "11px", marginBottom: "6px" }}>
            <span style={{ color: "var(--muted)" }}>Derived EVM Address</span>
            <span className="mono" style={{ color: "var(--muted)" }}>
              Placeholder Hash (PR 5)
            </span>
          </div>
          <div className="vp-address-bar">
            <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
              <LockIcon width={12} height={12} style={{ color: "var(--muted)", flexShrink: 0 }} />
              <code
                style={{
                  fontSize: "12px",
                  color: "var(--text-secondary)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {mpcAddress}
              </code>
            </div>
            <button
              type="button"
              className="vp-icon-btn"
              onClick={copyMpc}
              title="Copy placeholder derived EVM address"
            >
              <CopyIcon width={12} height={12} />
              {copiedMpc && <span>Copied</span>}
            </button>
          </div>
        </div>

        <div>
          <div className="vp-label" style={{ marginBottom: "12px" }}>
            Intent Pipeline State
          </div>
          <div>
            {steps.map((step, i) => (
              <div key={step.id} className="pipeline-step">
                <div className="pipeline-indicator">
                  <div className={`pipeline-circle ${step.status}`}>
                    {step.status === "done" ? <CheckIcon width={12} height={12} /> : step.id}
                  </div>
                  {i < steps.length - 1 && <div className="pipeline-line" />}
                </div>
                <div className="pipeline-content">
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                    <span
                      style={{
                        fontSize: "13px",
                        fontWeight: 500,
                        color: step.status === "pending" ? "var(--muted)" : "var(--text)",
                      }}
                    >
                      {step.title}
                    </span>
                    <span
                      style={{
                        fontSize: "11px",
                        fontWeight: 500,
                        color:
                          step.status === "done"
                            ? "var(--accent)"
                            : step.status === "active"
                            ? "var(--blue)"
                            : "var(--muted)",
                      }}
                    >
                      {step.label}
                    </span>
                  </div>
                  <div style={{ fontSize: "12px", color: "var(--muted)", marginTop: "2px" }}>
                    {step.detail}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
