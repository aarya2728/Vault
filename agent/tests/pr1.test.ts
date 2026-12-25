import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { loadState, saveState } from "../src/state.js";

const BASE_ENV: Record<string, string> = {
  NEAR_NETWORK: "mainnet",
  VAULT_CONTRACT: "vault.example.near",
  AGENT_ACCOUNT: "agent.example.near",
  AGENT_PRIVATE_KEY: "ed25519:placeholder",
  ORIGIN_ASSET: "nep141:usdc.near",
  DESTINATION_ASSET: "nep141:arb-usdc.omft.near",
  DESTINATION_RECIPIENT: "0x1111111111111111111111111111111111111111",
  QUOTE_DRY: "false",
  DRY_RUN: "false",
  MARKET_DATA_MODE: "verified",
};

function withEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
  const keys = new Set([
    ...Object.keys(BASE_ENV),
    ...Object.keys(overrides),
    "AUTO_CLOSE_MOCK",
    "MOCK_RETURN_ACCOUNT",
    "MOCK_RETURN_PRIVATE_KEY",
    "MOCK_YIELD_BPS",
    "MARKET_DATA_MODE",
  ]);
  const backup = new Map<string, string | undefined>();
  for (const key of keys) {
    backup.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    for (const [key, value] of Object.entries({ ...BASE_ENV, ...overrides })) {
      if (value !== undefined) process.env[key] = value;
    }
    fn();
  } finally {
    for (const [key, value] of backup.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("PR 1: circuit-breaker state persistence", () => {
  it("persists and restores anomalyStreak, breakerTrippedAtMs, and breakerReason", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vp-state-test-"));
    try {
      const stateFile = join(dir, "state.json");
      const trippedAt = 1_700_000_123_456;
      await saveState(stateFile, {
        version: 1,
        lastRunMs: 1_700_000_100_000,
        lastAction: "circuit_breaker_tripped",
        position: null,
        anomalyStreak: 3,
        breakerTrippedAtMs: trippedAt,
        breakerReason: "quote cost 420bps > 350bps",
      });

      const loaded = await loadState(stateFile);
      assert.equal(loaded.anomalyStreak, 3);
      assert.equal(loaded.breakerTrippedAtMs, trippedAt);
      assert.equal(loaded.breakerReason, "quote cost 420bps > 350bps");
      assert.equal(loaded.lastAction, "circuit_breaker_tripped");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sanitizes invalid breaker fields when loading state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vp-state-bad-"));
    try {
      const stateFile = join(dir, "state.json");
      await writeFile(
        stateFile,
        JSON.stringify({
          version: 1,
          lastRunMs: null,
          lastAction: null,
          position: null,
          anomalyStreak: -5,
          breakerTrippedAtMs: "invalid",
          breakerReason: 123,
        }),
        "utf8",
      );

      const loaded = await loadState(stateFile);
      assert.equal(loaded.anomalyStreak, 0);
      assert.equal(loaded.breakerTrippedAtMs, null);
      assert.equal(loaded.breakerReason, null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("PR 1: production config blocks mock inputs", () => {
  it("allows clean live mainnet config with verified market data mode", () => {
    withEnv({}, () => {
      const cfg = loadConfig();
      assert.equal(cfg.dryRun, false);
      assert.equal(cfg.marketDataMode, "verified");
      assert.equal(cfg.mockYieldBps, 0);
    });
  });

  it("rejects AUTO_CLOSE_MOCK=true when DRY_RUN=false", () => {
    withEnv({ AUTO_CLOSE_MOCK: "true" }, () => {
      assert.throws(() => loadConfig(), /AUTO_CLOSE_MOCK is forbidden/);
    });
  });

  it("rejects MOCK_RETURN_ACCOUNT when DRY_RUN=false", () => {
    withEnv({ MOCK_RETURN_ACCOUNT: "treasury.near" }, () => {
      assert.throws(() => loadConfig(), /MOCK_RETURN_ACCOUNT/);
    });
  });

  it("rejects MOCK_RETURN_PRIVATE_KEY when DRY_RUN=false", () => {
    withEnv({ MOCK_RETURN_PRIVATE_KEY: "ed25519:fake" }, () => {
      assert.throws(() => loadConfig(), /MOCK_RETURN_PRIVATE_KEY/);
    });
  });

  it("rejects MOCK_YIELD_BPS when DRY_RUN=false", () => {
    withEnv({ MOCK_YIELD_BPS: "100" }, () => {
      assert.throws(() => loadConfig(), /MOCK_YIELD_BPS is forbidden/);
    });
  });

  it("rejects MARKET_DATA_MODE=modeled when DRY_RUN=false", () => {
    withEnv({ MARKET_DATA_MODE: "modeled" }, () => {
      assert.throws(() => loadConfig(), /MARKET_DATA_MODE must be 'verified'/);
    });
  });

  it("allows DRY_RUN=true dev defaults with modeled market data", () => {
    withEnv(
      {
        DRY_RUN: "true",
        NEAR_NETWORK: "testnet",
        MARKET_DATA_MODE: undefined,
      },
      () => {
        const cfg = loadConfig();
        assert.equal(cfg.dryRun, true);
        assert.equal(cfg.marketDataMode, "modeled");
      },
    );
  });
});
