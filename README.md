# VaultPilot

VaultPilot is a single-asset NEAR NEP-141 stablecoin vault (target asset: USDC, 6 decimals) with on-chain policy guardrails, timelocked governance, virtual-offset share accounting, an epoch-based redemption queue, multi-position tracking, and a scoped off-chain agent targeting cross-chain routing via **NEAR Intents (1Click API)**.

This branch (`feat/production-accounting-v1`) transitions the codebase from a prototype toward a security-first, non-custodial v1 protocol defined in [`docs/accounting/ACCOUNTING_SPEC.md`](docs/accounting/ACCOUNTING_SPEC.md). **It is unaudited and intended for testnet and simulation use only.**

---

## Table of Contents

1. [Implementation Status](#implementation-status)
2. [System Architecture](#system-architecture)
3. [Smart Contract (`contracts/`)](#smart-contract-contracts)
   - [Core Accounting & Share Math](#core-accounting--share-math)
   - [Epoch-Based Redemption Queue](#epoch-based-redemption-queue)
   - [Multi-Position Portfolio & MPC Derivation](#multi-position-portfolio--mpc-derivation)
   - [Governance & Timelock Controls](#governance--timelock-controls)
   - [Contract Method Reference](#contract-method-reference)
   - [NEP-297 Event Schema](#nep-297-event-schema)
4. [Autonomous Agent (`agent/`)](#autonomous-agent-agent)
   - [Key Sandboxing & Production Guards](#key-sandboxing--production-guards)
   - [Lifecycle & Circuit Breaker](#lifecycle--circuit-breaker)
   - [Spread & Strategy Math](#spread--strategy-math)
   - [Agent Environment Variables](#agent-environment-variables)
5. [Web Terminal Dashboard (`dashboard/`)](#web-terminal-dashboard-dashboard)
   - [Views & Terminology](#views--terminology)
   - [Wallet Integration & Demo Mode](#wallet-integration--demo-mode)
   - [Dashboard Environment Variables](#dashboard-environment-variables)
6. [Known Prototype Gaps](#known-prototype-gaps)
7. [Locked-In v1 Design Decisions & Roadmap](#locked-in-v1-design-decisions--roadmap)
8. [Repository Structure](#repository-structure)
9. [Build, Test & Deployment](#build-test--deployment)
10. [Security Model & Scope Boundaries](#security-model--scope-boundaries)

---

## Implementation Status

| Component | Current State (`feat/production-accounting-v1`, PR 1) |
| --- | --- |
| Formal accounting specification | Drafted and red-team amended in [`docs/accounting/ACCOUNTING_SPEC.md`](docs/accounting/ACCOUNTING_SPEC.md) |
| Governance timelock & bypass removal | **Implemented (PR 1)**: 48h default delay (`172_800_000` ms), direct policy/param setters removed, unified `propose_param_change` / `execute_param_change` / `cancel_param_proposal` |
| Production mock blocking & circuit breaker persistence | **Implemented (PR 1)**: `DRY_RUN=false` rejects mock vars & modeled APYs; `index.ts` fails closed; `state.ts` persists/sanitizes breaker fields; `mock-return.ts` blocks `mainnet` and `DRY_RUN=false` |
| Dashboard honesty & demo disclosures | **Implemented (PR 1)**: `DEMO MODE` banner, dynamic timelock display, disconnected wallet `—` state, `NEP-141 SHARES` / `Virtual Share Offsets` / `MPC Custody (Pending)` labels, single-owner notice |
| Double-entry NAV, loss-aware settlement, replay protection | **Pending (PR 2A–PR 2B)**: contract still uses aggregate `actual - previous_idle` balance deltas and blocks returns below principal |
| Unified FIFO withdrawal queue | **Pending (PR 3)**: contract still exposes separate `withdraw` and single-slot-per-account `request_withdrawal` |
| Sandbox, invariant & adversarial tests | **Pending (PR 4)**: unit tests exist in `contracts/src/lib.rs` and `agent/tests/pr1.test.ts` |
| Real NEAR Chain Signatures MPC derivation | **Pending (PR 5)**: `get_derived_evm_address` currently returns a deterministic `keccak256` hash, not an MPC signer `derived_public_key` |
| EVM executor, reconciliation, Morpho Blue adapter & Admin console | **Pending (PR 6)**: external venue APYs are modeled only; no live Arbitrum lending adapter yet |

---

## System Architecture

```text
                       ┌───────────────────────────────────────────┐
                       │         Depositor / Owner (NEAR)          │
                       └────────────────────┬──────────────────────┘
                                            │ ft_transfer_call / withdraw /
                                            │ request_withdrawal / timelocked governance
                                            ▼
┌──────────────────────────────────────────────────────────────────────────────────────────┐
│                              VaultPilot Contract (NEAR)                                  │
│                                                                                          │
│  • Internal NEP-141 Share Ledger           • Epoch Redemption Queue (request/claim/cancel)│
│  • Virtual Share Offsets                   • Multi-Position Storage (LookupMap)          │
│  • Policy Guardrails (policy.rs)           • 48h Timelocked Policy & Param Proposals     │
└────────────────────┬──────────────────────────────────────────┬──────────────────────────┘
                     │ ft_transfer                              │ keccak256 pseudo-address
                     ▼                                          │ (real MPC pending PR 5)
┌───────────────────────────────────────────┐                   ▼
│       1Click Solver Intents API           │     ┌────────────────────────────────────────┐
│                                           │     │   Destination EVM Recipient            │
│  • POST /v0/quote (mainnet asset IDs)     │────▶│   Target v1: Arbitrum Morpho Blue      │
│  • GET  /v0/status (depositAddress poll)  │     │   (no live EVM adapter until PR 6)     │
└───────────────────────────────────────────┘     └────────────────────────────────────────┘
                     ▲                                          │
                     │ rebalance_out / rebalance_in             │ ft_balance_of (prototype
                     │ (Function-Call Key ONLY)                 │ delta; attributed in PR 2B)
┌───────────────────────────────────────────┐                   ▼
│        Autonomous Agent (agent/)          │     ┌────────────────────────────────────────┐
│                                           │     │   Settlement & Epoch Advancement       │
│  • Fail-closed verified market-data gate  │     │   • Requires returned >= principal     │
│  • Persisted Anomaly Circuit Breaker      │     │   • Releases deployed -> idle          │
│  • JSONL Decision Log + /api/history      │     │   • Increments current_epoch           │
└───────────────────────────────────────────┘     └────────────────────────────────────────┘
```

---

## Smart Contract (`contracts/`)

Implemented in Rust using `near-sdk = "5"` ([`contracts/src/lib.rs`](contracts/src/lib.rs) and [`contracts/src/policy.rs`](contracts/src/policy.rs)).

### Core Accounting & Share Math

* **Current Prototype NAV**: `total_assets = idle_assets + deployed_assets`. Yield is not accrued optimistically off-chain; settlement currently reads the vault token's `ft_balance_of`.
* **Inflation & Donation Mitigation**:
  * `MIN_FIRST_DEPOSIT = 1_000` token units when `total_shares == 0` (locked to raise to `1_000_000` / 1 USDC in PR 2A).
  * Virtual offsets (`VIRTUAL_SHARES = 1_000_000`, `VIRTUAL_ASSETS = 1_000_000`, `SHARE_PRICE_SCALE = 1e24`):
    * `shares_for_deposit(assets) = assets * (total_shares + VIRTUAL_SHARES) / (total_assets + VIRTUAL_ASSETS)`
    * `assets_for_shares(shares) = shares * (total_assets + VIRTUAL_ASSETS) / (total_shares + VIRTUAL_SHARES)`
    * `share_price = (total_assets + VIRTUAL_ASSETS) * 1e24 / (total_shares + VIRTUAL_SHARES)`
  * Note: This is a NEAR NEP-141 vault with an internal share ledger (`VP-USDC`), **not** an ERC-4626 contract.
* **Async Callback Safety**: Outbound `ft_transfer` calls attach `#[private]` callbacks (`on_withdraw`, `on_claim_withdrawal`, `on_rebalance_out`). Failed transfers restore burned shares or revert optimistic idle/deployed/daily accounting.
* **Pause Behavior**: Setting `paused = true` halts new deposits (`ft_on_transfer`) and outbound agent moves (`rebalance_out` / `rebalance_out_portfolio`). Direct `withdraw` remains open against `idle_assets`.

### Epoch-Based Redemption Queue

1. **`request_withdrawal(shares: U128)`**: Moves `shares` from the caller's balance into `queued_shares` under a `QueuedWithdrawal` record tagged with `current_epoch`. Marks `"ready"` when `idle_assets >= assets && deployed_assets == 0`, else `"pending"`.
2. **Epoch Advancement**: Successful settlement in `on_rebalance_in_position` increments `current_epoch += 1`.
3. **`claim_withdrawal()`**: Checks `idle_assets >= assets`, removes the ticket, burns reserved shares, updates `total_assets` / `idle_assets`, and initiates `ft_transfer` with `on_claim_withdrawal` rollback.
4. **`cancel_withdrawal_request()`**: Deletes the caller's pending ticket and restores reserved shares.

*(See [Known Prototype Gaps](#known-prototype-gaps) for FIFO, pricing-crystallization, and multi-ticket defects addressed in PR 3.)*

### Multi-Position Portfolio & MPC Derivation

* **Storage**: Tracks open positions in `positions: LookupMap<u64, Position>` and `active_position_ids: Vec<u64>`, capped by `max_active_positions` (default `5`, configurable `1..=20` via timelock).
* **Funding Lock**: While `pending_move.status == "funding"`, additional outbound moves are rejected until `on_rebalance_out` resolves.
* **Position Settlement**: `rebalance_in_position(position_id, reason)` settles one position by `position_id` (falling back to `deployed_assets` if `None` or missing — tracked in [Known Prototype Gaps](#known-prototype-gaps)).
* **Pseudo-MPC Address Derivation (Pending PR 5)**:
  * `mpc_signer` defaults to `v1.signer-prod.testnet` (changeable only through timelocked `GovernanceParam::MpcSigner`).
  * `get_derived_evm_address(path)` currently computes `env::keccak256_array(format!("{}:{}", env::current_account_id(), path))` and formats the last 20 bytes as `0x...`. **This is placeholder deterministic hashing, not a NEAR Chain Signatures MPC-controlled address.** Real `derived_public_key` querying and secp256k1 keccak256 derivation are scheduled for PR 5.

### Governance & Timelock Controls

* **On-Chain Policy (`contracts/src/policy.rs`)**: `Policy` derives `Clone, Debug, PartialEq` and validates:
  * `min_move > 0`, `max_per_move > 0`, `min_move <= max_per_move`
  * `daily_cap >= max_per_move` (rolling UTC bucket via `block_timestamp / DAY_NS`)
  * `max_slippage_bps <= 10_000`
  * `allowed_destination_assets`: 1..=16 non-empty asset IDs, max 128 bytes each.
* **Mandatory Timelock (PR 1)**:
  * `DEFAULT_TIMELOCK_DURATION_MS = 172_800_000` (48 hours); `MIN_TIMELOCK_DURATION_MS = 3_600_000` (1 hour).
  * **Removed direct setters**: `set_policy`, `set_agent`, `set_timelock_duration`, `set_max_active_positions`, and `set_mpc_signer` have been removed.
  * **Policy proposals**: `propose_policy(policy)` → wait until `eta_ms` → `execute_policy()` (or `cancel_policy_proposal()`). Silent overwriting of an existing pending proposal is rejected; cancel first.
  * **Parameter proposals**: `propose_param_change(param: GovernanceParam)` → wait until `eta_ms` → `execute_param_change()` (or `cancel_param_proposal()`). Silent overwriting is rejected.
    ```rust
    pub enum GovernanceParam {
        TimelockDurationMs(u64),
        MaxActivePositions(u32),
        MpcSigner(AccountId),
        Agent(AccountId),
    }
    ```
  * **Immediate emergency controls**: `pause(paused)` and `set_agent_enabled(enabled)` execute immediately without timelock.

### Contract Method Reference

| Category | Method | Caller | Description |
| --- | --- | --- | --- |
| **Init** | `new(owner, token, agent, policy)` | Deployer | Initializes vault, policy, epoch `1`, `timelock_duration_ms = 48h`, `max_active_positions = 5`, and default `mpc_signer`. |
| **User** | `ft_on_transfer(sender_id, amount, _msg)` | `token` contract | Deposits NEP-141 tokens and mints proportional shares. |
| **User** | `withdraw(shares)` | Any depositor | Burns shares for idle assets; reverts if `idle_assets < assets`. |
| **User** | `request_withdrawal(shares)` | Any depositor | Reserves shares in the epoch redemption queue. |
| **User** | `claim_withdrawal()` | Any depositor | Claims tokens for queued ticket when `idle_assets` covers it. |
| **User** | `cancel_withdrawal_request()` | Any depositor | Cancels caller's queued ticket and restores shares. |
| **Agent** | `rebalance_out(amount, destination_asset, deposit_address, min_out, reason)` | `agent` | Wrapper for `rebalance_out_portfolio` with inferred venue and derived address. |
| **Agent** | `rebalance_out_portfolio(..., venue, recipient_evm_address)` | `agent` | Opens a tracked `Position` within policy & concurrency caps and initiates `ft_transfer`. |
| **Agent** | `rebalance_in(reason)` / `rebalance_in_position(position_id, reason)` | `agent` | Reads `ft_balance_of`, checks returned principal, settles position, advances epoch. |
| **Owner** | `pause(paused)` / `set_agent_enabled(enabled)` | `owner` | Immediate incident controls for pausing vault inflows/moves or disabling the agent. |
| **Owner** | `propose_policy(policy)` / `execute_policy()` / `cancel_policy_proposal()` | `owner` | Timelocked policy queue (cannot overwrite pending proposal). |
| **Owner** | `propose_param_change(param)` / `execute_param_change()` / `cancel_param_proposal()` | `owner` | Timelocked queue for `TimelockDurationMs`, `MaxActivePositions`, `MpcSigner`, or `Agent`. |
| **Owner** | `emergency_reset_position(reason)` | `owner` | Prototype recovery shortcut clearing all active positions and setting `total_assets = idle_assets`. |
| **Views** | `get_summary()` | Anyone | Returns `VaultSummary` including `timelock_duration_ms`, `pending_policy_proposal`, `pending_param_proposal`, `active_positions`, and `mpc_derived_address`. |
| **Views** | `get_active_positions()` / `get_position(id)` / `get_pending_moves()` | Anyone | Inspects open `Position` records and legacy `PendingMove`. |
| **Views** | `get_max_active_positions()` / `get_mpc_signer()` / `get_derived_evm_address(path)` | Anyone | Inspects slot cap, signer account ID, and current placeholder EVM address. |
| **Views** | `get_withdrawal_request(account_id)` / `get_current_epoch()` / `get_queued_shares()` | Anyone | Inspects redemption queue ticket and epoch state. |
| **Views** | `get_policy()` / `get_policy_proposal()` / `get_param_proposal()` / `get_timelock_duration_ms()` | Anyone | Inspects active guardrails and queued governance proposals. |
| **Views** | `get_shares(account_id)` / `preview_deposit(amount)` / `preview_withdraw(shares)` | Anyone | Queries user share balance and deposit/redemption previews. |
| **Views** | `get_rebalance_count()` / `get_rebalances(from_index, limit)` | Anyone | Paginated rebalance record ledger. |

### NEP-297 Event Schema

Events emit `EVENT_JSON:{"standard":"vaultpilot","version":"1.0.0","event":"<name>","data":{...}}`:

* **User**: `deposit`, `withdraw`, `withdraw_reverted`, `withdrawal_queued`, `withdrawal_claimed`, `claim_withdrawal_reverted`, `withdrawal_request_cancelled`
* **Agent**: `rebalance_out`, `rebalance_out_reverted`, `settle`
* **Owner / Governance**: `pause`, `set_agent_enabled`, `policy_proposed`, `policy_executed`, `policy_proposal_cancelled`, `param_change_proposed`, `param_change_executed`, `param_change_cancelled`, `set_timelock_duration`, `set_max_active_positions`, `set_mpc_signer`, `set_agent`, `emergency_reset`

---

## Autonomous Agent (`agent/`)

Implemented in TypeScript (`near-api-js v7`, `dotenv`, native `fetch`).

### Key Sandboxing & Production Guards

* **Function-Call Key Enforcement (`src/wallet.ts`)**: Inspects access keys on startup and rejects `FullAccess` keys or keys not scoped to `receiver_id = VAULT_CONTRACT` with `method_names` containing `rebalance_out` and `rebalance_in`.
* **Production Mock Blocking (`src/config.ts`, PR 1)**: When `DRY_RUN=false`, `loadConfig()` throws if any of the following are set:
  * `AUTO_CLOSE_MOCK=true`
  * `MOCK_RETURN_ACCOUNT` or `MOCK_RETURN_PRIVATE_KEY`
  * `MOCK_YIELD_BPS`
  * `MARKET_DATA_MODE !== "verified"`
  * Forces `mockYieldBps = 0` when `!dryRun`.
* **Fail-Closed Market Data Gate (`src/index.ts`, PR 1)**: When `!config.dryRun && config.marketDataMode === "verified"`, the agent logs `verified_market_data_unavailable`, persists `lastAction = "blocked_unverified_market_data"`, and refuses to open new live positions with modeled APYs (pending PR 6 verified Morpho adapter).
* **Demo Helper Isolation (`src/mock-return.ts`, PR 1)**: Refuses execution when `NEAR_NETWORK === "mainnet"` or `DRY_RUN === "false"`.
* **Agent Key Registration (`scripts/setup-agent-key.ts`, PR 1)**: Submits `propose_param_change({ param: { Agent: agentAccountId } })` rather than the removed `set_agent`, and notes that `execute_param_change` must run after the timelock ETA elapses.

### Lifecycle & Circuit Breaker

* **Position State Machine (`src/index.ts`, `src/state.ts`)**: Persists active execution phase (`outbound_pending` → `outbound_completed` → `awaiting_return` → `settling`) to `STATE_FILE` (`data/state.json`) via atomic temp-file rename.
* **1Click API Client (`src/intents.ts`)**:
  * `POST /v0/quote` (`swapType: "EXACT_INPUT"`, `depositType: "ORIGIN_CHAIN"`, `recipientType: "DESTINATION_CHAIN"`, `refundTo: VAULT_CONTRACT`).
  * `GET /v0/status?depositAddress=...` polling every `STATUS_POLL_INTERVAL_MS` (`30000` ms default).
  * `requestReturnQuote()` checks return-leg pricing with `dry: true`.
* **Persisted Circuit Breaker (`src/state.ts`, PR 1)**: Tracks consecutive cycles where `quoteCostBps > ANOMALY_COST_BPS` (`350`) or `gasCostBps > ANOMALY_GAS_COST_BPS` (`150`). After `CIRCUIT_BREAKER_THRESHOLD` (`3`) anomalies, pauses new entries for `CIRCUIT_BREAKER_COOLDOWN_MS` (`21600000` ms / 6h) without blocking settlements. `loadState()` validates, sanitizes, and restores `anomalyStreak`, `breakerTrippedAtMs`, and `breakerReason` across restarts.
* **Telemetry & History API (`src/logger.ts`, `src/history-server.ts`)**: Appends JSONL records to `LOG_FILE` (`data/rebalances.jsonl`) and serves read-only `GET /api/history` on `HISTORY_PORT` (`8787`).

### Spread & Strategy Math

Implemented in [`agent/src/strategy.ts`](agent/src/strategy.ts) and [`agent/src/venue.ts`](agent/src/venue.ts) (used only in `DRY_RUN=true` / `MARKET_DATA_MODE=modeled` until PR 6):

```text
priceCostBps      = ((amountInUsd - amountOutUsd) / amountInUsd) * 10_000
gasCostBps        = ((gasUnits * gasPriceYoctoPerGas * nearUsd / 1e24) / amountInUsd) * 10_000
costBps           = priceCostBps + gasCostBps
annualizedCostBps = (costBps * 365) / max(holdDays, 1)
netSpreadBps      = externalApyBps - nearApyBps - annualizedCostBps
enter             = netSpreadBps > minSpreadBps
```

`venue.ts` ranks five modeled external venues around `EXTERNAL_APY_BPS`; these are **not** live protocol rates.

### Agent Environment Variables

See [`agent/.env.example`](agent/.env.example):

* **NEAR**: `NEAR_NETWORK`, `NEAR_RPC_URL`, `VAULT_CONTRACT`, `AGENT_ACCOUNT`, `AGENT_PRIVATE_KEY`
* **1Click**: `ONECLICK_BASE_URL`, `ONECLICK_JWT`, `QUOTE_DRY`, `ORIGIN_ASSET`, `DESTINATION_ASSET`, `DESTINATION_RECIPIENT`, `ORIGIN_DECIMALS`, `DESTINATION_DECIMALS`
* **Strategy**: `REBALANCE_AMOUNT`, `SLIPPAGE_BPS`, `MIN_SPREAD_BPS`, `NEAR_APY_BPS`, `EXTERNAL_APY_BPS`, `HOLD_DAYS`, `NEAR_USD`, `GAS_UNITS`
* **Loop & Mode**: `POLL_INTERVAL_MS`, `POSITION_MAX_MS`, `DRY_RUN`, `MARKET_DATA_MODE` (`"verified"` required when `DRY_RUN=false`; `"modeled"` allowed only when `DRY_RUN=true`), `STATUS_POLL_INTERVAL_MS`, `STATUS_POLL_MAX_RETRIES`
* **Circuit Breaker**: `CIRCUIT_BREAKER_THRESHOLD`, `CIRCUIT_BREAKER_COOLDOWN_MS`, `ANOMALY_COST_BPS`, `ANOMALY_GAS_COST_BPS`
* **Logging**: `LOG_FILE`, `STATE_FILE`, `HISTORY_PORT`
* **Testnet Demo Only (forbidden when `DRY_RUN=false` or on `mainnet`)**: `AUTO_CLOSE_MOCK`, `MOCK_RETURN_ACCOUNT`, `MOCK_RETURN_PRIVATE_KEY`, `MOCK_YIELD_BPS`

---

## Web Terminal Dashboard (`dashboard/`)

Built with React 19, TypeScript, Vite 6, Tailwind CSS v4, and `@hot-labs/near-connect` (`#080B0C` canvas, `#0D1214` card surface, `#1A2226` 1px borders, `#10B981` emerald accents, tabular `JetBrains Mono`).

### Views & Terminology

1. **`Overview`** (`VaultDashboardHero`, `UserPosition`, `ActiveMoveCard`, `OwnerControls`):
   * Hero summary strip with dynamic `<N>h Timelock` derived from `summary.timelock_duration_ms`, plus `MPC Custody (Pending)` and `Virtual Share Offsets` pills.
   * `Manage Position`: displays `—` when wallet is disconnected and disables `MAX`; labels internal vault shares as `NEP-141 SHARES` (or `SIMULATED • NEP-141` in simulated mode).
   * `Epoch Redemption Queue`: claim and cancel controls for queued withdrawal tickets.
   * `Governance & Timelock`: live countdown on pending policy proposals, pause/resume toggle, and explicit footer: `Single owner account (<owner>) — multisig migration pending.`
2. **`Yield & Routing`** (`VaultYieldCalculator`, `QuoteSimulator`, `PolicyCard`): hold-horizon calculator, live 1Click mainnet quote simulator validated against `Policy`, and policy guardrail viewer.
3. **`MPC Custody`** (`MpcCustodyView`): multi-position cards, copyable derived address, telemetry drawer, and event table (`DEMO_SUMMARY` populates illustrative positions when no live contract is connected).
4. **`Audit Log`** (`RebalanceTable`, `DecisionStream`): searchable contract ledger with CSV/JSON export and optional live agent stream via `VITE_AGENT_LOG_URL`.

*(Separation of a typed read-model service layer, 6-state data-status badges, `proof_mode` disclosure, and a role-gated `AdminConsole` is scheduled for PR 6.)*

### Wallet Integration & Demo Mode

* **`@hot-labs/near-connect` (`NearProvider.tsx`, `WalletBar.tsx`)**: On `testnet`, **Meteor Wallet**, **Intear Wallet**, **Nightly Wallet**, and **Ledger** appear (HOT Wallet and MyNearWallet do not declare `testnet: true` in the selector manifest).
* **`DEMO MODE` Banner (`App.tsx`, PR 1)**: Whenever `VITE_VAULT_CONTRACT` is unset or live RPC loading fails, a prominent amber `DEMO MODE` / `SIMULATED` banner is displayed across the app. Simulated wallet sessions mutate local client state only.

### Dashboard Environment Variables

See [`dashboard/.env.example`](dashboard/.env.example):

```env
VITE_NEAR_NETWORK=testnet
VITE_NEAR_RPC_URL=https://rpc.testnet.near.org
VITE_VAULT_CONTRACT=vault.you.testnet
VITE_TOKEN_SYMBOL=USDC
VITE_TOKEN_DECIMALS=6
VITE_ONECLICK_BASE_URL=https://1click.chaindefuser.com
# Optional: read-only feed from `npm run history` in agent/
# VITE_AGENT_LOG_URL=http://127.0.0.1:8787/api/history
```

---

## Known Prototype Gaps

Documented in detail in [`docs/accounting/ACCOUNTING_SPEC.md`](docs/accounting/ACCOUNTING_SPEC.md) and scheduled for PR 2A–PR 6:

1. **Aggregate delta settlement (`contracts/src/lib.rs:798`)**: `let returned = actual - previous_idle;` allows cross-position misattribution and direct donation capture.
2. **Missing position status check (`contracts/src/lib.rs:800–817`)**: `on_rebalance_in_position` does not require the target `position_id` to be active/non-terminal; missing IDs fall back to zeroing all `deployed_assets`.
3. **Loss-blocking settlement (`contracts/src/lib.rs:808`)**: `require!(returned >= required_principal)` prevents realizing losses, slippage, or fees.
4. **Destructive `emergency_reset_position` (`contracts/src/lib.rs:1062`)**: wipes all active positions at once and sets `total_assets = idle_assets`.
5. **Unrestricted caller inputs**: `rebalance_out_portfolio` accepts caller-supplied `recipient_evm_address`, `venue`, and `deposit_address`.
6. **Pseudo-MPC address (`contracts/src/lib.rs:1149`)**: `keccak256(contract:path)` instead of querying the Chain Signatures signer's `derived_public_key`.
7. **Withdrawal queue accounting**: `request_withdrawal` locks `assets_allocated` while shares remain in `total_shares`; `claim_withdrawal` and `withdraw` do not enforce FIFO; `on_claim_withdrawal` overwrites `requested_at_ms` on revert.
8. **Cross-day callback rollback (`contracts/src/lib.rs:696`)**: `on_rebalance_out` decrements `daily_moved` without checking UTC day rollover.
9. **Record/position ID collision (`contracts/src/lib.rs:1291`)**: `record()` reuses `self.rebalances.len() as u64` instead of monotonic counters.
10. **`u128` intermediate share math (`contracts/src/lib.rs:1242,1257`)**: multiplication needs `U256` intermediates to prevent overflow.
11. **Single-owner control & legacy agent wiring**: single owner account pending 4-role RBAC/multisig; `agent/src/index.ts` startup reconciliation only reads `summary.pending_move`, and `rpc.ts` / `wallet.ts` target legacy `rebalance_out` / `rebalance_in`.

---

## Locked-In v1 Design Decisions & Roadmap

Core v1 design decisions locked for PR 2A–PR 6:

| Area | Locked Decision |
| --- | --- |
| Cross-chain verification | `AttestedQuorum` (**2-of-3** distinct NEAR attestors, **1h** challenge window, L1-finalized Arbitrum state); `TrustedRelayer` testnet/local only |
| Upgrade strategy | Clean v1 contract redeploy (remove legacy `PendingMove` / `rebalance_out` / `rebalance_in` compatibility) |
| RBAC (4 roles) | `Owner/Multisig`, `RiskAdmin` (timelocked `Policy`), `EmergencyGuardian` (instant pause/disable/dispute/challenge/recovery flag), `Agent` (execution/unwind only, cannot self-attest) |
| NAV & transit policy | `T` (`OutboundPending`, `Returning`, `Settling`) in `net_nav` pre-deadline (`transit_haircut_bps = 0` default); `verified_nav` always excludes `T` and `U_carry`; `Disputed`/`RecoveryPending` moves carry to `U_carry` and face principal to `E_exp`, freezing deposits and new allocations |
| Return ingress | `ft_transfer_call` structured memo (primary) + `AttestedQuorum`-verified plain `ft_transfer` fallback (capped at attested amount) |
| Withdrawals | Unified FIFO queue only (no separate instant `withdraw`), full-fill only, permissionless `process_withdrawal_queue(max_tickets)`, max 10 active tickets/account, auto-finalize head ticket when queue is empty and `I_free` covers it |
| Target market & fees | Single **Arbitrum One Morpho Blue** market, `MIN_FIRST_DEPOSIT = 1_000_000` (1 USDC), `0%` fees in v1 (`L_fee` schema slot retained) |
| Admin UI | Role-gated `AdminConsole` inside `dashboard/` (hidden unless connected wallet holds `Owner`, `RiskAdmin`, or `EmergencyGuardian`) |

Implementation sequence (separate reviewable PRs):

1. **PR 1 (completed on this branch)**: Block production mocks, persist circuit breaker, remove direct governance setters, sync 48h timelock, honest dashboard labels & `DEMO MODE` banner.
2. **PR 2A**: Refactor `contracts/src/` into `accounting/`, `positions/`, `governance/`, `policy.rs`; clean v1 schema; 4-role RBAC; monotonic IDs; `U256` share math; disjoint NAV buckets (`T` incl. `Settling`, `U_carry`, `E_exp`, `L_fee`); deposit/allocation freeze on impaired positions; UTC rollback fix.
3. **PR 2B**: Attributed settlement, `AttestedQuorum` 2-of-3 + 1h challenge window + L1 finality, atomic `EvidenceStatus::Reserved -> Consumed` replay registry, principal-first partial returns, mark-to-settlement conservation (`INV-10`), timelocked loss write-off.
4. **PR 3**: Unified FIFO withdrawal queue, `payouts_in_flight` (`Claiming`) accounting, lossless revert metadata.
5. **PR 4**: `near-workspaces` Sandbox, adversarial, and invariant tests (`INV-1`–`INV-14`).
6. **PR 5**: Real NEAR Chain Signatures `derived_public_key` secp256k1 keccak256 derivation and signed testnet EVM transaction verification.
7. **PR 6**: Minimal Arbitrum One EVM strategy executor (exact approvals), L1-finality reconciliation, single Morpho Blue market adapter, dashboard typed read-model layer + 6-state data-status badges + role-gated `AdminConsole`.

---

## Repository Structure

```text
vault-pilot/
├── .github/workflows/
│   ├── ci.yml                            # cargo test, wasm32 build, agent typecheck, dashboard build
│   └── pages.yml                         # GitHub Pages dashboard deploy
├── docs/
│   └── accounting/
│       └── ACCOUNTING_SPEC.md            # Normative v1 accounting spec & red-team gap audit
├── contracts/
│   ├── Cargo.toml
│   └── src/
│       ├── lib.rs                        # Vault state, shares, epoch queue, timelock, positions, unit tests
│       └── policy.rs                     # Policy struct (PartialEq), validation, destination allowlist
├── agent/
│   ├── package.json
│   ├── .env.example
│   ├── .env.setup.example
│   ├── src/
│   │   ├── index.ts                      # Polling loop, fail-closed market-data gate, circuit breaker
│   │   ├── config.ts                     # Env loader & DRY_RUN=false mock rejection
│   │   ├── intents.ts                    # 1Click /v0/tokens, /v0/quote, /v0/status client
│   │   ├── strategy.ts                   # Spread, gas cost, and net-alpha math
│   │   ├── venue.ts                      # Modeled venue ranking (dry-run only until PR 6)
│   │   ├── wallet.ts                     # On-chain function-call key scope verification
│   │   ├── rpc.ts                        # NEAR view calls, gas price, signed tx submission
│   │   ├── state.ts                      # Atomic JSON persistence with breaker sanitization
│   │   ├── logger.ts                     # Append-only JSONL logger
│   │   ├── history-server.ts             # Read-only HTTP server (/api/history)
│   │   ├── mock-return.ts                # Testnet/dry-run-only treasury return helper
│   │   └── types.ts                      # Shared TypeScript interfaces
│   ├── scripts/
│   │   ├── demo-walkthrough.ts           # Self-contained lifecycle simulation
│   │   ├── deploy-vault.ts               # Account creation, wasm deploy, and init
│   │   ├── setup-agent-key.ts            # Scoped key generator + propose_param_change(Agent)
│   │   └── lib.ts                        # Shared script helpers
│   └── tests/
│       └── pr1.test.ts                   # PR 1 unit tests (breaker persistence + prod mock guards)
└── dashboard/
    ├── package.json
    ├── index.html
    ├── .env.example
    └── src/
        ├── App.tsx                       # Shell, DEMO MODE banner, 4-tab nav
        ├── main.tsx
        ├── styles.css                    # Terminal theme CSS tokens and layout
        ├── providers/
        │   ├── NearProvider.tsx          # @hot-labs/near-connect + simulated testnet wallet
        │   └── ThemeProvider.tsx
        ├── lib/
        │   ├── vault.ts                  # Contract RPC wrappers, share math, 1Click client
        │   └── demo.ts                   # Simulated vault summary, positions, queue, logs
        └── components/
            ├── VaultDashboardHero.tsx
            ├── UserPosition.tsx
            ├── ActiveMoveCard.tsx
            ├── OwnerControls.tsx
            ├── MpcCustodyView.tsx
            ├── VaultYieldCalculator.tsx
            ├── QuoteSimulator.tsx
            ├── PolicyCard.tsx
            ├── RebalanceTable.tsx
            ├── DecisionStream.tsx
            ├── WalletBar.tsx
            └── Icons.tsx
```

---

## Build, Test & Deployment

### 1. Agent Typecheck, PR 1 Tests & Simulation

```bash
cd agent
npm install
npm run typecheck
npx tsx --test tests/pr1.test.ts
npm run demo:walkthrough
```

*(Note: `.github/workflows/ci.yml` currently runs `npm run typecheck` for `agent/`; run `npx tsx --test tests/pr1.test.ts` locally until added to CI.)*

### 2. Smart Contract Tests & Wasm Build

```bash
cd contracts
cargo test
cargo build --release --target wasm32-unknown-unknown
```

Automated on Linux in [`.github/workflows/ci.yml`](.github/workflows/ci.yml), which uploads `vault_pilot_contract.wasm` as a build artifact. On Windows without MSVC `link.exe`, run contract tests in Linux/CI.

### 3. Testnet Contract Deployment & Agent Key Proposal

```bash
cd agent
cp .env.setup.example .env.setup
# Populate OWNER_ACCOUNT, OWNER_PRIVATE_KEY, VAULT_CONTRACT, VAULT_PRIVATE_KEY, VAULT_TOKEN, AGENT_ACCOUNT, POLICY_ALLOWED_ASSETS
npm install
npm run deploy
npm run setup:agent
```

`setup:agent` submits a timelocked `propose_param_change({ param: { Agent: agentAccountId } })` call; execute `execute_param_change` after `timelock_duration_ms` elapses. Register the vault for NEP-145 token storage before the first deposit:

```bash
near call <VAULT_TOKEN> storage_deposit '{"account_id":"<VAULT_CONTRACT>"}' \
  --accountId <OWNER_ACCOUNT> --deposit 0.00125
```

### 4. Run Agent & History Server (Dry-Run Mode)

```bash
cd agent
cp .env.example .env
npm run dev          # Autonomous loop (DRY_RUN=true, MARKET_DATA_MODE=modeled by default)
npm run history      # Serves /api/history on port 8787
```

`npm run mock:return` is strictly limited to testnet with `DRY_RUN=true`; live mode (`DRY_RUN=false`) rejects `AUTO_CLOSE_MOCK=true`, all `MOCK_*` variables, and `MARKET_DATA_MODE=modeled`.

### 5. Run Dashboard Locally

```bash
cd dashboard
cp .env.example .env
npm install
npm run build        # tsc --noEmit && vite build
npm run dev          # http://localhost:5173
```

---

## Security Model & Scope Boundaries

* **Unaudited Prototype**: Not externally audited. Do not deposit real or mainnet funds.
* **No Guaranteed Yield / Instant Liquidity**: Deployed capital carries venue, bridge/solver, execution, and smart-contract risk. Losses are possible (and loss-aware settlement is required before mainnet — PR 2B).
* **Single Owner Today**: Administration is currently controlled by a single owner account; 4-role RBAC and multisig governance are planned for PR 2A+.
* **No Verified MPC Custody Yet**: `get_derived_evm_address` is a placeholder hash, not a Chain Signatures MPC key (PR 5).
* **No Live Lending Market Yet**: External venue APYs are modeled only; `agent/src/index.ts` fails closed in live `verified` mode until PR 6 integrates a real Arbitrum One Morpho Blue market.
* **1Click Mainnet Quotes**: NEAR Intents has no testnet; dry-run quoting queries mainnet asset IDs (`nep141:...`) without submitting deposits.
