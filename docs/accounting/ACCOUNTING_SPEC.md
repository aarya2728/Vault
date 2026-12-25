# VaultPilot Formal Accounting Specification (v1)

**Branch:** `feat/production-accounting-v1`  
**Scope:** Single-asset NEP-141 USDC vault on NEAR with asynchronous cross-chain execution (NEAR Intents + verified NEAR Chain Signatures MPC + single Morpho Blue lending market target).  
**Status:** Normative design specification — **must be implemented and verified by unit, Sandbox, and invariant tests before any Morpho integration or mainnet deployment.**

---

## 1. Design Principle & Completion Criterion

> **Every asset movement must have a unique execution identity, a verifiable source and destination, and an unambiguous accounting result.**

The current prototype (`contracts/src/lib.rs`) tracks vault solvency using aggregate balance deltas (`actual - previous_idle`), mixes record IDs with position IDs, forbids realizing losses, locks withdrawal prices while shares remain in `total_shares`, and derives pseudo-EVM addresses with `keccak256`. This specification replaces those assumptions with double-entry conservation rules, an explicit position lifecycle state machine, loss-aware settlement, crystallized epoch withdrawals, idempotent receipt tracking, and independent cross-chain reconciliation.

### 1.1 Scope Boundaries

- **Base asset:** Single NEP-141 stablecoin (USDC, `6` decimals, `1` base unit = `1` micro-USDC, integer type `u128`).
- **Share token:** Internal vault accounting unit `VP-USDC` (`6` decimals, `u128`).
- **Trust model:** On-chain contracts enforce share math, state transitions, exposure bounds, replay protection, and governance timelocks. Off-chain agents coordinate execution and submit evidence; an agent **cannot** unilaterally create assets, rewrite principal, clear exposure, or settle a position from an unattributed balance increase.
- **No guaranteed yield / instant liquidity:** Capital deployed cross-chain is subject to venue, bridge/solver, execution, and smart-contract risk. Losses are explicitly representable and reduce NAV proportionally.

---

## 2. Units, Constants & Canonical State

| Symbol | Identifier | Type | Value / Definition |
| --- | --- | --- | --- |
| $A_{\text{v}}$ | `VIRTUAL_ASSETS` | `u128` | `1_000_000` (`1.0` USDC virtual offset, matching `contracts/src/lib.rs:165`) |
| $S_{\text{v}}$ | `VIRTUAL_SHARES` | `u128` | `1_000_000` (`1.0` VP-USDC virtual offset, matching `contracts/src/lib.rs:164`) |
| $D_{\min}$ | `MIN_FIRST_DEPOSIT` | `u128` | `1_000` micro-USDC minimum when $S_{\text{total}} = 0$ (`contracts/src/lib.rs:161`; review raising to `1_000_000` before mainnet) |
| $K$ | `SHARE_PRICE_SCALE` | `u128` | $10^{24}$ (`contracts/src/lib.rs:145`) |
| $I$ | `idle_assets` | `u128` | Attributed USDC held by the vault contract on NEAR (both free and withdrawal-reserved) |
| $I_{\text{res}}$ | `reserved_assets` | `u128` | Subset of $I$ strictly segregated to back finalized, claimable withdrawal liabilities ($L_{\text{claim}}$) |
| $I_{\text{free}}$ | `idle_free()` | `u128` | $I - I_{\text{res}}$; liquidity eligible for new outbound deployments or instant withdrawals |
| $B_{\text{buf}}$ | `min_idle_buffer` | `u128` | Policy-configured minimum $I_{\text{free}}$ buffer retained after outbound deployments |
| $U_{\text{unattr}}$ | `unattributed_assets()` | `u128` | $\max(0, \text{ft\_balance\_of}(\text{vault}) - I)$; direct transfers or unattributed returns (never counted in NAV) |
| $T$ | `assets_in_transit` | `u128` | Sum of carried book value for positions in `OutboundPending` or `Returning` |
| $V$ | `verified_deployed` | `u128` | Sum of independently verified value for positions in `Received`, `Invested`, `Active`, or `UnwindPending` |
| $U_{\text{exp}}$ | `disputed_exposure` | `u128` | Sum of remaining principal for positions in `Disputed`, `PartiallyRecovered`, or `RecoveryPending` (disclosed separately) |
| $L_{\text{claim}}$ | `claimable_liabilities` | `u128` | Sum of USDC owed to finalized withdrawal tickets whose shares are already burned |
| $L_{\text{fee}}$ | `accrued_fee_liabilities` | `u128` | Recognized protocol/performance fees owed but not yet paid out |
| $S_{\text{total}}$ | `total_shares` | `u128` | Sum of active user share balances plus floating `Pending` queued shares |
| $S_{\text{queued}}$ | `queued_shares` | `u128` | Subset of $S_{\text{total}}$ locked in `Pending` (floating-price) withdrawal tickets |
| $S_{\text{user}}(u)$ | `shares[u]` | `u128` | Unqueued transferable/redeemable shares owned by account $u$ |

### 2.1 Unique Monotonic Identifiers

Record indices (`rebalances.len()`) **must not** be reused as position or execution IDs (`contracts/src/lib.rs:1178`). Maintain dedicated monotonic counters starting at `1`:

- `next_position_id: u64` — unique identifier for each investment position lifecycle.
- `next_execution_id: u64` — unique identifier for every discrete outbound, investment, unwind, return, refund, or recovery movement.
- `next_withdrawal_id: u64` — unique FIFO identifier for every redemption ticket (supports multiple tickets per account and strict ordering).
- `next_epoch_id: u64` — monotonic redemption epoch identifier.
- `next_proposal_id: u64` — monotonic governance proposal identifier.

Every cross-chain or token movement must additionally bind a deterministic **evidence key**:

- **NEAR leg:** `(chain_id = "near:mainnet" | "near:testnet", tx_hash, receipt_id)`
- **EVM leg:** `(chain_id = u64, tx_hash, log_index)`

All consumed evidence keys are stored permanently in `processed_evidence: LookupMap<String, u64>` mapping `evidence_key -> execution_id`.

---

## 3. Formal NAV & Share Math Specification

### 3.1 Canonical NAV Definitions

$$
\text{NAV}_{\text{gross}} = I + T + V
$$

$$
\text{NAV}_{\text{net}} = \text{NAV}_{\text{gross}} - L_{\text{claim}} - L_{\text{fee}}
$$

Note the strict conservation link between $I_{\text{res}}$ and $L_{\text{claim}}$:

$$
I_{\text{res}} = L_{\text{claim}} \implies I - L_{\text{claim}} = I_{\text{free}}
$$

Therefore, when no other fees are accrued ($L_{\text{fee}} = 0$):

$$
\text{NAV}_{\text{net}} = I_{\text{free}} + T + V
$$

Additional reporting metrics (exposed in views and monitoring, never silently conflated):

| Metric | Formula | Purpose |
| --- | --- | --- |
| `gross_nav` | $I + T + V$ | Total book assets recognized on-chain (including segregated withdrawal cash) |
| `net_nav` | $\text{NAV}_{\text{gross}} - L_{\text{claim}} - L_{\text{fee}}$ | Equity backing $S_{\text{total}}$ |
| `verified_nav` | $I_{\text{free}} + V - L_{\text{fee}}$ | Net equity excluding assets currently in transit ($T$) |
| `withdrawable_liquidity` | $I_{\text{free}}$ | Maximum USDC redeemable immediately without waiting for unwinds |
| `disputed_exposure` | $U_{\text{exp}}$ | Principal in `Disputed` / `PartiallyRecovered` / `RecoveryPending` |
| `unattributed_balance` | $\max(0, \text{ft\_balance\_of}(\text{vault}) - I)$ | Unverified/donated tokens physically in the contract but excluded from NAV |
| `realized_pnl_cumulative` | $\sum \text{profit} - \sum \text{loss}$ | Net cumulative closed/recognized strategy P&L |
| `unrealized_pnl` | $\sum_{p \in \text{Active}} (V_p - P^{\text{rem}}_p)$ | Difference between verified market value and remaining cost basis |

> **Rule — Unverified inflows never inflate NAV:** Direct `ft_transfer` calls to the vault contract do **not** increment `idle_assets` or `net_nav`. Only `ft_on_transfer` deposits (which mint shares) and verified, execution-ID-attributed settlement returns/refunds (which adjust `position` state and `idle_assets`) modify $I$.

> **Rule — Carrying value on `Disputed` / `RecoveryPending`:** When a position moves from `Active`/`OutboundPending`/`Returning` into `Disputed` or `RecoveryPending`, its carried amount must **not** remain silently mixed into $V$ (verified deployed). Choose one policy before mainnet via governance parameter (default: **conservative**):
> - **Conservative (recommended v1 default):** Move remaining principal into $U_{\text{exp}}$ (separate disclosure), retain `carry = 0` in `V` only if written down via `LossRecognized`; while `Disputed`/`RecoveryPending`, freeze new deposits? At minimum **freeze all new outbound allocations**, block instant price-locking, and display `carried_nav` alongside `verified_nav` and `disputed_exposure` so depositors see the exact impaired range.

### 3.2 Share Conversion & Rounding Rules

Rounding **always favors the vault** (remaining depositors):

- **Deposit (`assets -> shares`):** Round **down** (`floor`).
  $$
  \text{shares\_for\_deposit}(a) = \left\lfloor \frac{a \cdot (S_{\text{total}} + S_{\text{v}})}{\text{NAV}_{\text{net}} + A_{\text{v}}} \right\rfloor
  $$
  Reject if $a = 0$, if $S_{\text{total}} = 0 \land a < D_{\min}$, or if result is `0`.

- **Redemption (`shares -> assets`):** Round **down** (`floor`).
  $$
  \text{assets\_for\_shares}(s) = \begin{cases} 0 & \text{if } S_{\text{total}} = 0 \\ \left\lfloor \dfrac{s \cdot (\text{NAV}_{\text{net}} + A_{\text{v}})}{S_{\text{total}} + S_{\text{v}}} \right\rfloor & \text{otherwise} \end{cases}
  $$
  Reject if $s = 0$ or result is `0`.

- **Share-price view (scaled by $10^{24}$):**
  $$
  P = \left\lfloor \frac{(\text{NAV}_{\text{net}} + A_{\text{v}}) \cdot 10^{24}}{S_{\text{total}} + S_{\text{v}}} \right\rfloor
  $$

- **Overflow safety:** Use `U256` / checked `u256` intermediate math for `a * (S_total + S_v)` and `s * (NAV_net + A_v)` so large balances cannot panic on `u128::checked_mul`. (Currently `contracts/src/lib.rs:1139,1157` multiplies in `u128`.)

- **Arithmetic on `idle_assets`:** Never allow `saturating_sub` to mask an accounting underflow in core invariants; use checked subtraction (`checked_sub().expect(...)`) in accounting mutations so bugs fail loudly and revert atomically.

---

## 4. Position Lifecycle State Machine

Each position tracks a distinct record keyed by `position_id: u64`:

```rust
pub enum PositionStatus {
    // Happy path
    Created,            // Authorized on NEAR, not yet transferred
    OutboundPending,    // Outbound ft_transfer in flight or awaiting destination receipt
    Received,           // Destination EVM receipt verified (raw USDC at EVM executor)
    Invested,           // Supply tx into approved lending market verified
    Active,             // Monitored & valued on-chain (accruing yield / risk tracked)
    UnwindPending,      // Withdrawal from lending market requested
    Returning,          // Assets in cross-chain return leg back to NEAR
    Settling,           // Return receipt lock held; awaiting NEAR balance/proof confirmation
    Closed,             // Terminal: principal fully returned, final P&L recorded

    // Exception & recovery states
    Failed,             // Terminal: outbound transfer reverted (0 assets left vault)
    Disputed,           // Evidence conflict or unverified claim; new allocations frozen
    PartiallyRecovered, // Non-final partial return received; remaining principal still open
    LossRecognized,     // Terminal: remaining principal closed via verified/timelocked write-off
    RecoveryPending,    // Timeout/outage exceeded SLA; awaits recovery or governance resolution
}
```

### 4.1 Position Accounting Fields

Every `Position` stores:

- `position_id: u64` — immutable monotonic ID.
- `outbound_execution_id: u64` — unique ID of the outbound leg.
- `chain_id: u64` & `protocol_id: String` & `market_id: String` — allowlisted destination tuple (e.g., Arbitrum One `42161`, Morpho Blue, immutable 32-byte market ID).
- `evm_controller: String` — MPC-derived address verified against signer public key (not `keccak256` hash).
- `deposit_address: AccountId` — quote-bound 1Click deposit address.
- `principal_initial: u128` — USDC deducted from $I_{\text{free}}$ on outbound `ft_transfer`.
- `min_out_dest: u128` — minimum destination USDC enforced by quote/policy.
- `dest_received_verified: u128` — verified USDC received at destination executor.
- `dest_deposited_verified: u128` — verified USDC supplied to the lending market (and lending share tokens received).
- `dest_withdrawn_verified: u128` — cumulative verified USDC redeemed from the lending market.
- `principal_returned: u128` — cumulative USDC principal verified back in NEAR vault.
- `principal_written_off: u128` — cumulative realized principal loss written off.
- `realized_profit: u128` — cumulative verified profit above `principal_initial`.
- `realized_loss: u128` — cumulative verified loss below `principal_initial`.
- `carry_value: u128` — current contribution of this position to $T$ or $V$ (always `0` in terminal states).
- `execution_fees_observed: u128` — cumulative observed bridge/swap/gas fees (informational breakdown; already reflected in net returned amount).
- `daily_bucket: u64` — UTC day bucket when `outbound_execution_id` consumed `daily_cap`.
- `created_at_ms: u64`, `updated_at_ms: u64`, `deadline_ms: u64`.
- `active_settlement_execution_id: Option<u64>` — per-position lock preventing concurrent settlement races.
- `source_tx_refs: Vec<String>`, `dest_tx_refs: Vec<String>`.

Derived invariant per position:

$$
P^{\text{rem}}_p = \text{principal\_initial} - \text{principal\_returned} - \text{principal\_written\_off} \ge 0
$$

### 4.2 Allowed State Transitions

```text
Created ──▶ OutboundPending ──▶ Received ──▶ Invested ──▶ Active ──▶ UnwindPending ──▶ Returning ──▶ Settling ──▶ Closed
                │                   │            │           │             │               │            │
                ├──▶ Failed         │            │           │             │               │            ├──▶ PartiallyRecovered
                ├──▶ RecoveryPending┴────────────┴───────────┴─────────────┴───────────────┘            ├──▶ LossRecognized
                └──▶ Disputed ◀─────────────────────────────────────────────────────────────────────────┴──▶ Disputed
                                                                                                              │
PartiallyRecovered ──▶ Returning / Settling / RecoveryPending / LossRecognized / Disputed ────────────────────┘
RecoveryPending    ──▶ Received / Returning / PartiallyRecovered / LossRecognized / Disputed
```

| From | To | Trigger & Authorized Caller | Preconditions | Accounting Mutation | Timeout / Failure Rule |
| --- | --- | --- | --- | --- | --- |
| *(none)* | `Created` | `authorize_position` (Agent) | `!paused`, `agent_enabled`, market allowlisted, `amount <= I_free - B_buf`, caps & concurrency OK, valid MPC address | Assign `position_id`, `execution_id`; record `daily_bucket` | Expire if not funded before deadline |
| `Created` | `OutboundPending` | `dispatch_outbound` (Agent / internal atomic step) | `outbound_lock == None`; quote & `min_out` valid | `I -= amount`, `I_free -= amount`, `T += amount`, `carry_value = amount`, `daily_moved += amount`; set `outbound_lock = Some(exec_id)` | Promise failure triggers callback |
| `OutboundPending` | `Failed` | `on_rebalance_out` (`#[private]` callback) | `exec_id` matches `outbound_lock`, `promise_result == Failed` | `I += amount`, `T -= amount`, `carry_value = 0`; decrement `daily_moved` **only if** `current_day() == pos.daily_bucket`; clear `outbound_lock` | If callback never runs: `RecoveryPending`, never auto-discard |
| `OutboundPending` | `OutboundPending` *(confirmed sent)* | `on_rebalance_out` (`#[private]` callback) | `exec_id` matches, `promise_result == Success` | Mark `near_transfer_confirmed = true`; clear `outbound_lock` | Awaits destination receipt; **cannot** jump to `Closed` |
| `OutboundPending` | `Received` | `confirm_destination_receipt` (Verifier / Coordinator) | Evidence key unused; verified EVM receipt matches `execution_id`, `evm_controller`, `token`, `amount >= min_out_dest` | `T -= carry_before`; `V += verified_amount`; recognize outbound swap/bridge delta (`carry_before - verified_amount` as `unrealized`/execution cost if conservative, or keep `carry_value = verified_amount`); mark evidence key used | If `verified_amount < min_out_dest`: transition to `Disputed` + alert |
| `Received` | `Invested` | `confirm_investment` (Verifier / Coordinator) | Evidence key unused; supply tx into exact `(chain_id, protocol_id, market_id)` verified | Record `dest_deposited_verified`, lending share balance; update `carry_value` | If stuck past SLA -> `RecoveryPending` |
| `Invested` | `Active` | `activate_position` / `update_valuation` (Verifier) | Market healthy & valuation receipt valid | Update `V` delta to verified mark (only if proof mode allows unrealized gains; otherwise keep cost basis) | Stale valuation freezes new entries |
| `Active` | `UnwindPending` | `request_unwind` (Agent) | Position healthy or forced by withdrawal/risk policy | Record unwind `execution_id` and `deadline_ms` | Timeout -> `RecoveryPending` |
| `UnwindPending` | `Returning` | `confirm_unwind_and_return` (Verifier) | Evidence key unused; withdraw tx + cross-chain return initiation verified | Record `dest_withdrawn_verified`; move `carry_value` from `V` to `T` | If `dest_withdrawn < principal_remaining`, flag potential loss |
| `Returning` | `Settling` | `begin_settlement` (Agent / Verifier) | `active_settlement_execution_id == None`; settlement `execution_id` + evidence key unused | Set `active_settlement_execution_id = Some(exec_id)` | Rejects concurrent settlement on same `position_id` |
| `Settling` | `Closed` / `PartiallyRecovered` / `LossRecognized` | `on_settle_position` (`#[private]`) | Verified attributed amount `actual_returned` confirmed on NEAR | See Section 5 exact formulas; clear lock; mark evidence key used; increment `current_epoch_id` | On callback failure: clear lock, keep position in `Returning`/`PartiallyRecovered` |
| Any non-terminal | `RecoveryPending` | `flag_recovery_pending` (Guardian / Verifier / Agent after `deadline_ms`) | `now >= deadline_ms` or confirmed incident | Move `carry_value` out of `V` into `U_exp`; **freeze new outbound allocations** | Awaits recovery or timelocked `recognize_loss` |
| Any non-terminal | `Disputed` | `flag_disputed` (Guardian / Verifier) | Conflicting evidence or reconciliation mismatch > tolerance | Move `carry_value` into `U_exp`; **freeze new outbound allocations** | Manual/multisig review required |
| `PartiallyRecovered` / `RecoveryPending` / `Disputed` | `LossRecognized` | `execute_loss_writeoff` (Multisig after timelock) | Proposal approved & ETA elapsed; remaining recovery exhausted | Write off `loss = P_rem`; `realized_loss += loss`; `principal_written_off += loss`; `U_exp -= carry`; `carry_value = 0`; preserve permanent record | Terminal; never erases prior audit trail |

> **Forbidden Transition:** No transition may jump directly from `OutboundPending` to `Closed` based on an off-chain HTTP API status (`SUCCESS`). A direct return/refund without investing must still provide verified NEAR receipt attribution (`actual_returned`) and settle through `Settling` -> `Closed` / `PartiallyRecovered` / `LossRecognized`.

---

## 5. Partial Returns, Realized Losses & Profit Attribution

### 5.1 Elimination of Aggregate Balance Delta Attribution

The current contract calculates:

```rust
let returned = actual - previous_idle; // contracts/src/lib.rs:774
```

This is unsafe when multiple positions are open, when a refund overlaps a return, or when a third party donates tokens via direct `ft_transfer`.

**v1 Requirement:** Every return into the Vault must be attributed to a specific `(position_id, execution_id)` through one of two mechanisms:

1. **Primary (Preferred):** Return legs arrive via `ft_transfer_call` with structured memo/msg `{ "kind": "settlement", "position_id": <u64>, "execution_id": <u64>, "evidence_id": "<hash>", "is_final": <bool> }`. The `token` contract guarantees exact `amount` arrived in that receipt — zero ambiguity with concurrent returns or donations.
2. **Fallback (When 1Click uses plain `ft_transfer` to recipient):** The Vault maintains a **verified settlement attestation** (or relayer/proof submission) recording exact `(position_id, execution_id, evidence_key, expected_amount, source_tx_hash)` AND asserts `ft_balance_of(vault) - (I + already_reserved_returns) >= expected_amount` before attributing **at most** `expected_amount` (never sweeping arbitrary excess surplus into a single position's yield!).

### 5.2 Exact Settlement Equations

Let position $p$ have remaining principal $P^{\text{rem}} = \text{principal\_initial} - \text{principal\_returned} - \text{principal\_written\_off}$ and current carried value $C_p$ (contributing to $T$ or $V$ or $U_{\text{exp}}$). Upon a verified attributed return of $a > 0$ with finality flag `is_final`:

#### Case A — Profitable Final Return (`is_final == true`, $a > P^{\text{rem}}$)
- $\text{profit} = a - P^{\text{rem}}$
- `principal_returned` $\mathrel{+}= P^{\text{rem}}$
- `realized_profit` $\mathrel{+}= \text{profit}$
- $I \mathrel{+}= a$
- Remove $C_p$ from its bucket ($T$, $V$, or $U_{\text{exp}}$); set `carry_value = 0`
- $\Delta \text{NAV}_{\text{net}} = a - C_p$ (equals $+\text{profit}$ when $C_p = P^{\text{rem}}$)
- `status = Closed`; remove $p$ from `active_position_ids`; `current_epoch_id += 1`

#### Case B — Break-Even Final Return (`is_final == true`, $a = P^{\text{rem}}$)
- `principal_returned` $\mathrel{+}= a$
- $I \mathrel{+}= a$; remove $C_p$ from bucket; set `carry_value = 0`
- $\Delta \text{NAV}_{\text{net}} = a - C_p$ (equals `0` when $C_p = P^{\text{rem}}$)
- `status = Closed`; remove $p$ from `active_position_ids`; `current_epoch_id += 1`

#### Case C — Loss-Bearing Final Return (`is_final == true`, $0 < a < P^{\text{rem}}$)
- $\text{loss} = P^{\text{rem}} - a$
- `principal_returned` $\mathrel{+}= a$
- `principal_written_off` $\mathrel{+}= \text{loss}$
- `realized_loss` $\mathrel{+}= \text{loss}$
- $I \mathrel{+}= a$; remove $C_p$ from bucket; set `carry_value = 0`
- $\Delta \text{NAV}_{\text{net}} = a - C_p$ (equals $-\text{loss}$ when $C_p = P^{\text{rem}}$)
- `status = LossRecognized`; remove $p$ from `active_position_ids`; `current_epoch_id += 1`

#### Case D — Partial Return (`is_final == false`, $0 < a < P^{\text{rem}}$)
- `principal_returned` $\mathrel{+}= a$
- $I \mathrel{+}= a$
- $\text{carry\_reduction} = \min(C_p, a)$
- Subtract `carry_reduction` from bucket ($T$, $V$, or $U_{\text{exp}}$) and from `carry_value`
- $\Delta \text{NAV}_{\text{net}} = a - \text{carry\_reduction}$ (equals `0` when $C_p \ge a$)
- `status = PartiallyRecovered`; position **stays** in `active_position_ids` until residual $P^{\text{rem}} = 0$

#### Case E — Partial Return With Over-Return (`is_final == false`, $a \ge P^{\text{rem}}$)
- Treat principal as fully repaid (`principal_returned += P_rem`), excess `a - P_rem` as `realized_profit`, keep `is_final` check strict or auto-close to `Closed` (recommended: **auto-require `is_final = true` when $a \ge P^{\text{rem}}$** so the caller cannot leave a zero-principal position open).

#### Case F — Zero Return / Expired Recovery
- Reject `actual_returned == 0` in settlement; transition to `RecoveryPending` past SLA.
- Only timelocked multisig governance (`execute_loss_writeoff`) may write off residual $P^{\text{rem}}$ (`realized_loss += P_rem`, `principal_written_off += P_rem`, `carry_value = 0`, `status = LossRecognized`).
- Late recovery after `LossRecognized` is permitted **only** via an explicit `record_late_recovery(position_id, execution_id, evidence_id, amount)` crediting $I$ and reducing net loss / recording recovery profit — never mutating historical `principal_written_off`.

### 5.3 Worked Numerical Verification

| Scenario | Before ($I_{\text{free}}, T, V, U_{\text{exp}}, L_{\text{claim}}, S_{\text{total}}$) | Event | After ($I_{\text{free}}, T, V, U_{\text{exp}}, L_{\text{claim}}, S_{\text{total}}$) | $\text{NAV}_{\text{net}}$ | Realized P&L |
| --- | --- | --- | --- | --- | --- |
| 1. Profit | `(0, 0, 1000, 0, 0, 1000)` | Pos #1 returns `1050` (`final=true`) | `(1050, 0, 0, 0, 0, 1000)` | `1000 -> 1050` | `+50` |
| 2. Loss | `(0, 0, 1000, 0, 0, 1000)` | Pos #1 returns `950` (`final=true`) | `(950, 0, 0, 0, 0, 1000)` | `1000 -> 950` | `-50` |
| 3a. Partial | `(200, 0, 1800, 0, 0, 2000)` (Pos #1=`1000`, Pos #2=`800`) | Pos #1 returns `400` (`final=false`) | `(600, 0, 1400, 0, 0, 2000)` (Pos #1 rem=`600`, Pos #2=`800`) | `2000 -> 2000` | `0` |
| 3b. Partial Final | `(600, 0, 1400, 0, 0, 2000)` | Pos #1 returns `620` (`final=true`) | `(1220, 0, 800, 0, 0, 2000)` (Pos #1 closed, Pos #2=`800`) | `2000 -> 2020` | `+20` |
| 4. Concurrent | `(0, 0, 1500, 0, 0, 1500)` (Pos #1=`1000`, Pos #2=`500`) | Pos #1=`1050` (`final`), Pos #2=`490` (`final`) | `(1540, 0, 0, 0, 0, 1500)` | `1500 -> 1540` | `+50, -10` (net `+40`) |
| 5. Direct Donation | `(200, 0, 1000, 0, 0, 1200)` | Unknown sender `ft_transfer(500)` | `I_free=200`, `U_unattr=500`, `V=1000` | `1200 -> 1200` | `0` (cannot claim as yield) |

---

## 6. Duplicate Execution & Settlement Prevention

Every mutating settlement, callback, or cross-chain receipt handler must enforce **all five** guards:

1. **Position state check:** `require!(pos.status.is_active_or_settling())`. Reject immediately if `status` is `Closed`, `Failed`, or `LossRecognized`. (Closes the existing bug in `contracts/src/lib.rs:776-786` where closed positions remain in `self.positions` and can be settled repeatedly.)
2. **Active registry membership check:** `require!(self.active_position_ids.contains(&position_id))`. Remove the fallback that sets `required_principal = self.deployed_assets` when `pos` is `None` (`contracts/src/lib.rs:777-781`).
3. **Per-position execution lock:** Reject `begin_settlement` if `active_settlement_execution_id.is_some()`. Clear lock in the `#[private]` callback for both success and failure branches **only if** the callback's `execution_id` matches the active lock.
4. **Permanent evidence registry:** Reject if `processed_evidence.contains_key(&evidence_key)`. Insert `evidence_key -> execution_id` atomically when the settlement is committed (never before promise resolution succeeds, unless reverted on failure).
5. **Callback identity & UTC bucket check:** In `on_rebalance_out`, match `outbound_lock == Some(execution_id)` and rollback `daily_moved` **only if** `current_day() == pos.daily_bucket` (prevents subtracting yesterday's reverted move from today's daily cap).

---

## 7. Withdrawal Share Accounting & Epoch Queue

### 7.1 Defect in Current Queue Design

In the current contract (`contracts/src/lib.rs:357-497`):

- `request_withdrawal` locks `assets_allocated = assets` when `idle >= assets && deployed == 0`, while keeping those shares inside `total_shares`. If a subsequent deployment incurs a loss, the locked ticket over-redeems and steals value from remaining LPs.
- `claim_withdrawal` ignores FIFO/epoch ordering, and instant `withdraw` ignores queued tickets — allowing queue jumping and starvation.
- `on_claim_withdrawal` overwrites `requested_at_ms` and forcibly converts floating tickets into fixed `assets_allocated` on transfer failure.

### 7.2 Production Two-Stage Crystallization Model

Every withdrawal ticket (`withdrawal_id: u64`) moves strictly through:

```text
Pending (floating shares) ──▶ Finalized / Claimable (shares burned, USDC segregated) ──▶ Claimed (paid out)
         │                                     │
         └──▶ Cancelled (shares restored)      └── (on ft_transfer fail) ──▶ Finalized / Claimable (restored intact)
```

1. **Request (`request_withdrawal(shares)`):**
   - Requires `shares > 0` and `shares[caller] >= shares`.
   - Deducts `shares` from `shares[caller]`, increments `queued_shares += shares`.
   - Creates `WithdrawalTicket { withdrawal_id, account_id, shares, epoch_id: current_epoch_id, requested_at_ms, status: Pending, assets_allocated: 0 }`.
   - **Floating price:** `shares` remains in `total_shares` while `Pending`. The depositor shares proportionally in all vault gains and losses until finalized.
   - **Multiple requests allowed:** Tickets are indexed by `withdrawal_id: u64` in strict FIFO order (oldest `withdrawal_id` first).

2. **Cancellation (`cancel_withdrawal(withdrawal_id)`):**
   - Permitted **only** while `status == Pending`.
   - Removes ticket, decrements `queued_shares -= shares`, restores `shares[caller] += shares`.

3. **Epoch / Batch Finalization (`process_withdrawal_queue(max_tickets)` — permissionless or operator/auto-triggered on settlement):**
   - Iterates tickets in **strict FIFO order** (`queue_head_id .. queue_tail_id`).
   - Computes current price `assets_needed = assets_for_shares(ticket.shares)` against live `NAV_net` and `total_shares` (rounded down).
   - **Full fill:** If `I_free >= assets_needed`:
     - Burn shares: `total_shares -= ticket.shares`, `queued_shares -= ticket.shares`.
     - Segregate cash: `I_res += assets_needed` (so `I_free -= assets_needed`), `L_claim += assets_needed`.
     - Set `ticket.assets_allocated = assets_needed`, `ticket.shares_burned = ticket.shares`, `ticket.status = Claimable`.
   - **Partial fill (optional, deterministic):** If `0 < I_free < assets_needed` and `ticket.allow_partial` (or global partial-fill flag enabled):
     - Compute `shares_filled = floor(I_free * (total_shares + S_v) / (NAV_net + A_v))` (clamped `<= ticket.shares`).
     - Compute `assets_filled = assets_for_shares(shares_filled)` (`<= I_free`).
     - Burn `shares_filled` from `total_shares` and `queued_shares`, leave `ticket.shares - shares_filled` in `Pending` (retaining original FIFO `withdrawal_id`!).
     - Segregate `assets_filled` into `I_res` and `L_claim` (crediting `claimable_by_ticket[withdrawal_id]` or issuing a sub-claim).
   - **Stop immediately** once `I_free` cannot satisfy the head ticket, preserving FIFO fairness (no later ticket may jump the queue!).

4. **Claim (`claim_withdrawal(withdrawal_id)`):**
   - Requires `ticket.status == Claimable` and `caller == ticket.account_id`.
   - Deducts `assets = ticket.assets_allocated` from `I`, `I_res`, and `L_claim` (so `NAV_net` and `total_shares` do **not** change at claim time!).
   - Marks ticket `Claiming` (or stores pending claim record) and sends `ft_transfer(caller, assets)` chained to `on_claim_withdrawal(withdrawal_id, assets)`.
   - On `PromiseResult::Failed`: restores `I += assets`, `I_res += assets`, `L_claim += assets`, and restores `ticket.status = Claimable` **with original `requested_at_ms`, `epoch_id`, and `assets_allocated` preserved**.

5. **Instant `withdraw(shares)` Interaction Rule:**
   - Instant `withdraw(shares)` is permitted **only** when the FIFO queue has no `Pending` tickets (`queued_shares == 0`) **and** `assets <= I_free`.
   - Otherwise, instant withdrawal must be rejected with guidance to call `request_withdrawal(shares)` so new instant exiters cannot starve queued depositors.
   - **Pause interaction:** `request_withdrawal`, `process_withdrawal_queue`, and `claim_withdrawal` remain **open** even when `paused == true`.

### 7.3 Worked Example: Withdrawal Crystallization Under Subsequent Loss

Suppose `NAV_net = 1,000`, `S_total = 1,000`, `I_free = 200`, `V = 800`, `I_res = 0`, `L_claim = 0`.
- User A queues `200` shares (`withdrawal_id = 1`). `I_free = 200 >= 200`.
- `process_withdrawal_queue` finalizes ticket #1:
  - Burns `200` shares (`S_total: 1,000 -> 800`, `S_queued: 200 -> 0`).
  - Segregates cash (`I_res: 0 -> 200`, `L_claim: 0 -> 200`, `I_free: 200 -> 0`, `I = 200`).
  - `NAV_net = 200 + 800 - 200 = 800`. Remaining LP share price = `800 / 800 = 1.0000` (ignoring virtual offset for clarity).
- Next, the deployed position suffers an `80` USDC loss (`V: 800 -> 720`).
  - `NAV_net = 200 + 720 - 200 = 720`. Remaining LP share price = `720 / 800 = 0.9000`.
- User A claims ticket #1 (`200` USDC):
  - `I: 200 -> 0`, `I_res: 200 -> 0`, `L_claim: 200 -> 0`.
  - `NAV_net = 0 + 720 - 0 = 720`. Remaining LP share price = `720 / 800 = 0.9000` — **zero cross-subsidy, zero insolvency!**

---

## 8. Cross-Chain Reconciliation & Custody Specification

### 8.1 Chain Signatures MPC Derivation Requirement

Replace the pseudo-derivation in `contracts/src/lib.rs:1036-1041` (`env::keccak256_array(format!("{}:{}", contract, path))`) with real NEAR Chain Signatures derivation:

1. Query `mpc_signer.derived_public_key(path, predecessor = current_account_id, key_version)`.
2. Parse the returned secp256k1 compressed/uncompressed public key (64-byte `X || Y` payload).
3. Derive the EVM address as `keccak256(uncompressed_pubkey_bytes[1..65])[12..32]`.
4. Store `(path, key_version, derived_pubkey, evm_address, verified_at_ms)` on-chain; reject outbound allocations to any `recipient_evm_address` that does not match the stored MPC-derived address (removing arbitrary `recipient_evm_address: Option<String>` overrides in `rebalance_out_portfolio`).
5. Validate signing authority on testnet with a real signed EVM transaction before enabling any live strategy.
6. Restrict `set_mpc_signer` to timelocked multisig governance.

### 8.2 Cross-Chain Evidence Record Schema

Every state transition backed by external-chain activity requires a normalized evidence record:

```rust
pub struct CrossChainEvidence {
    pub execution_id: u64,
    pub position_id: u64,
    pub leg: ExecutionLeg,          // Outbound | DestinationReceipt | Invest | Unwind | Return | Refund | Recovery
    pub source_chain_id: String,    // e.g., "near:mainnet"
    pub dest_chain_id: String,      // e.g., "eip155:42161"
    pub source_tx_ref: String,      // tx hash + receipt id
    pub dest_tx_ref: String,        // tx hash + log index
    pub block_number: u64,
    pub block_hash: String,
    pub protocol_id: String,        // e.g., "morpho-blue"
    pub market_id: String,          // immutable bytes32 market identifier
    pub token_address: String,      // verified ERC-20 / NEP-141 address
    pub token_decimals: u8,         // must equal 6
    pub verified_amount: U128,
    pub proof_mode: ProofMode,      // TrustedRelayer | AttestedQuorum | CryptographicProof
    pub submitted_by: AccountId,
    pub observed_at_ms: u64,
}
```

### 8.3 Verification Modes & Trust Assumptions

| Mode | How NEAR Validates Destination State | Primary Risk | Production Gate |
| --- | --- | --- | --- |
| `TrustedRelayer` | Single authorized operator submits `CrossChainEvidence` | Compromised relayer can forge profit/receipts | Testnet / internal dry-run only |
| `AttestedQuorum` | $M$-of-$N$ independent attestors sign EIP-712 / Ed25519 evidence digest + challenge window | Collusion of $M$ signers | Restricted mainnet beta with low cap & dispute window |
| `CryptographicProof` | On-chain verification of destination state/event proof (light client / ZK / messaging bridge) | Bridge/verifier contract bug | Target architecture for scaled mainnet TVL |

### 8.4 Continuous Reconciliation Loop & Freeze Trigger

The off-chain Reconciliation Engine compares NEAR state against independent destination-chain RPC reads (multiple providers) every cycle:

- **Balance check (NEAR):** Verify `ft_balance_of(vault) >= I`. Alert on any deficit (`CRITICAL — IMMEDIATE PAUSE`); track surplus (`> 0`) as `U_unattr`.
- **Position check (EVM):** For every active position, compute `discrepancy = |near_carry_value - verified_evm_position_value|`.
- **Freeze rule:** If `discrepancy > max_reconciliation_tolerance` OR `ft_balance_of(vault) < I` OR any position enters `Disputed` / `RecoveryPending`:
  1. Immediately halt new outbound allocations (`guardian_freeze()`).
  2. Emit high-priority operational alert.
  3. **Never** auto-adjust `idle_assets`, `deployed_assets`, or `carry_value` to silence the discrepancy.

---

## 9. Formal Protocol Invariants

Every PR modifying `contracts/` must prove these invariants under unit, Sandbox, and fuzz/property tests:

| ID | Invariant | Formal Predicate |
| --- | --- | --- |
| `INV-1` | Share conservation | $S_{\text{total}} = \sum_{u} S_{\text{user}}(u) + S_{\text{queued}}$ |
| `INV-2` | Queue share conservation | $S_{\text{queued}} = \sum_{t \in \text{Pending}} t.\text{shares}$ |
| `INV-3` | Physical token solvency | $\text{ft\_balance\_of}(\text{vault}) \ge I = I_{\text{free}} + I_{\text{res}}$ |
| `INV-4` | Withdrawal backing | $I_{\text{res}} = L_{\text{claim}} = \sum_{t \in \text{Claimable} \cup \text{Claiming}} t.\text{assets\_allocated}$ |
| `INV-5` | No double-counting | Each asset unit belongs to exactly one of: $I_{\text{free}}$, $I_{\text{res}}$, $T_p$, $V_p$, or $U_{\text{exp},p}$ |
| `INV-6` | Position uniqueness | All `position_id` in `active_position_ids` are unique and map to non-terminal `Position` records |
| `INV-7` | Principal conservation | For every position $p$: $P^{\text{initial}}_p = P^{\text{returned}}_p + P^{\text{written\_off}}_p + P^{\text{rem}}_p$ |
| `INV-8` | Terminal zero carry | For every $p \in \{\text{Closed}, \text{Failed}, \text{LossRecognized}\}$: $P^{\text{rem}}_p = 0 \land C_p = 0$ |
| `INV-9` | No duplicate settlement | No `evidence_key` can be consumed twice; no terminal `position_id` can accept a non-recovery settlement |
| `INV-10` | Loss reduces NAV | Any realized loss $\ell > 0$ strictly reduces $\text{NAV}_{\text{net}}$ by $\ell$ (absent simultaneous gains/deposits) |
| `INV-11` | Rounding favors vault | For any deposit $a$ followed immediately by full redemption of minted $s$: $\text{assets\_for\_shares}(s) \le a$ |
| `INV-12` | Unattributed isolation | Direct `ft_transfer` donation $\delta > 0$ leaves $I$, $\text{NAV}_{\text{net}}$, and $P$ unchanged |
| `INV-13` | Authorization boundary | Agent cannot alter policy, governance, signer, market allowlist, or withdraw user funds; direct `set_policy` removed |
| `INV-14` | Queue fairness | No ticket $t_2$ with `withdrawal_id > t_1.withdrawal_id` becomes `Claimable` before $t_1$ is filled or cancelled; instant `withdraw` reverts while `queued_shares > 0` |

---

## 10. Current Repository Gap Matrix (Verified Against Source)

| Area | Current Behavior (File & Line) | Risk | Target Fix in This Spec |
| --- | --- | --- | --- |
| Settlement attribution | `returned = actual - previous_idle` (`contracts/src/lib.rs:774`) | Cross-position misattribution, donation capture, double-counting | Attributed `(position_id, execution_id)` receipts (Sec. 5.1) |
| Closed position replay | `on_rebalance_in_position` skips active/status check (`contracts/src/lib.rs:776-786`) | Duplicate settlement subtracts `deployed_assets` twice; unknown `id` zeroes all `deployed_assets` | `active_position_ids` + terminal guard + `processed_evidence` (Sec. 6) |
| Loss handling | `require!(returned >= required_principal)` (`contracts/src/lib.rs:783-786`) | Any 1-unit fee/slippage/loss permanently blocks settlement | Loss-aware & partial settlement states (Sec. 5.2) |
| Emergency reset | `emergency_reset_position` wipes all active positions (`contracts/src/lib.rs:944-971`) | Silently erases healthy positions & orphans in-flight callbacks | Per-position `RecoveryPending` + timelocked `execute_loss_writeoff` (Sec. 4.2) |
| Outbound override | Arbitrary `recipient_evm_address` / `venue` (`contracts/src/lib.rs:546-596`) | Compromised agent redirects funds to attacker EVM address | Enforce allowlisted market & stored MPC-derived address (Sec. 8.1) |
| MPC derivation | `env::keccak256_array(seed)` (`contracts/src/lib.rs:1036-1041`) | Unspendable pseudo-address; zero custody | Real `derived_public_key` secp256k1 derivation (Sec. 8.1) |
| Policy bypass | Direct `set_policy` still exposed (`contracts/src/lib.rs:861-866`) | Instant unilateral cap/allowlist rewrite bypassing timelock | Remove direct `set_policy`; timelock all material config incl. `set_timelock_duration` & `set_mpc_signer` |
| Timelock mismatch | Contract default `86_400_000` ms / 24h (`contracts/src/lib.rs:146`); dashboard claims `"48h"` (`VaultDashboardHero.tsx:45`) | Misleading risk disclosure | Align constant, governance policy, and UI copy |
| Withdrawal pricing | `request_withdrawal` locks `assets_allocated` while shares remain in `total_shares` (`contracts/src/lib.rs:357-404`) | Fixed-claim drain of remaining LPs after a loss | Two-stage crystallization: burn shares & segregate `I_res = L_claim` (Sec. 7.2) |
| Queue fairness | `claim_withdrawal` ignores FIFO; `withdraw` ignores queue (`contracts/src/lib.rs:286-330,407-460`) | Queue jumping & starvation | Strict FIFO `withdrawal_id` queue; block `withdraw` while queued (Sec. 7.2) |
| Callback revert | `on_claim_withdrawal` resets `requested_at_ms` & forces fixed `assets_allocated` (`contracts/src/lib.rs:476-485`) | Breaks FIFO order & price semantics | Preserve original ticket metadata on revert (Sec. 7.2) |
| Daily cap rollback | `on_rebalance_out` subtracts `amount` across UTC rollover (`contracts/src/lib.rs:672`) | Under-enforces next day's cap | Store `daily_bucket` on outbound move; decrement only on same day (Sec. 4.2) |
| Record vs Position ID | `id = self.rebalances.len() as u64` (`contracts/src/lib.rs:1178`) | Coupled/non-contiguous identity | Dedicated monotonic counters (Sec. 2.1) |
| Share math overflow | Intermediate `u128::checked_mul` (`contracts/src/lib.rs:1139,1157`) | DoS on large share/asset balances | Wide integer (`U256`) intermediate math (Sec. 3.2) |
| Agent state persistence | `loadState()` drops `anomalyStreak`, `breakerTrippedAtMs`, `breakerReason` (`agent/src/state.ts:12-26`) | Circuit breaker resets on process restart | Persist full breaker state in `state.ts` |
| Agent startup sync | `reconcileOnStartup` checks only `summary.pending_move` (`agent/src/index.ts:100-154`) | Misses concurrent `active_positions` | Reconcile full `active_positions` set by `position_id` |
| Agent method mismatch | `rpc.ts:82-117` calls legacy `rebalance_out`/`rebalance_in`; `wallet.ts:71-78` checks only legacy names | Does not match multi-position API | Align scoped key methods & RPC callers with explicit position/execution IDs |
| Mock leakage in config | `mockYieldBps`, `autoCloseMock`, `externalApyBps`, `nearApyBps`, `mock-return.ts`, `venue.ts` templates | Risk of mock rates driving live decisions | Isolate mocks strictly under test/demo profiles; fail startup in production mode if set |

---

## 11. Implementation Sequence on `feat/production-accounting-v1`

1. **PR 1 — Production Config & Governance Cleanup (P0):** Remove production mock inputs from `agent/src/config.ts` (keep isolated under test/dev fixtures); fix `agent/src/state.ts` circuit-breaker persistence; remove direct `set_policy` bypass; put `set_timelock_duration`, `set_mpc_signer`, and `set_max_active_positions` behind timelocked governance; align timelock duration between contract and UI.
2. **PR 2 — Core Accounting & Position State Machine (P0/P1):** Split `contracts/src/` into `accounting/`, `positions/`, `withdrawals/`, `governance/`, and `policy.rs`. Implement monotonic IDs, `U256` share math, `PositionStatus` state machine, attributed settlement (`ft_transfer_call` memo + fallback check), partial returns, realized loss recognition, `processed_evidence` replay registry, and timelocked `execute_loss_writeoff`.
3. **PR 3 — Two-Stage Withdrawal Queue (P1):** Refactor `withdrawals/` to strict FIFO `withdrawal_id` tickets with `Pending -> Claimable -> Claimed`, `I_res == L_claim` segregation, partial fills, queue-blocking guard on instant `withdraw`, and lossless revert metadata.
4. **PR 4 — Sandbox, Adversarial & Invariant Tests (P1):** Add `near-workspaces` Sandbox integration tests plus fuzz/invariant suite verifying `INV-1` through `INV-14` and the attack checklist (inflation, donation, callback failure, duplicate settlement, concurrent returns, loss settlement, cross-day cap rollback, timelock bypass, queue starvation).
5. **PR 5 — Real Chain Signatures Custody Verification (P0/P1):** Replace pseudo-derivation with MPC `derived_public_key` + secp256k1 keccak256 derivation and verify a live signed testnet EVM transaction before starting EVM executor or Morpho Blue integration.
