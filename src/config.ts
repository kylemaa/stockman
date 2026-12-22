import 'dotenv/config'

/**
 * Central config for the portfolio backtester. Everything tunable lives here so
 * that a cached run and a baseline (`--no-cache`) run share identical
 * parameters — the only variable between them should be whether the Pomerene
 * trajectory cache is wrapping the agent.
 */

function envList(name: string, fallback: string[]): string[] {
  const raw = process.env[name]
  if (!raw) return fallback
  return raw
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
}

export const config = {
  /** The universe Claude manages. Comma-separated in SYMBOLS env. */
  symbols: envList('SYMBOLS', ['AAPL', 'NVDA', 'TSLA', 'MSFT', 'AMZN']),

  startDate: process.env.START_DATE ?? '2021-06-01',
  endDate: process.env.END_DATE ?? '2026-06-01',

  /** Virtual broker starting cash, in USD. */
  startingCash: Number(process.env.STARTING_CASH ?? 100_000),

  /**
   * One "base" buy in USD. The agent's conviction scales this (see risk.ts):
   * a high-conviction BUY deploys up to 2x, a normal BUY 1x. Always capped by
   * the risk limits below.
   */
  baseTradeUsd: Number(process.env.BASE_TRADE_USD ?? 4_000),

  /** Indicator windows. */
  rsiPeriod: 14,
  smaPeriod: 50,

  /** ── Risk limits (enforced deterministically in risk.ts) ───────────── */

  /** No single position may exceed this fraction of total equity. */
  maxPositionPct: Number(process.env.MAX_POSITION_PCT ?? 0.25),
  /** Never spend cash below this fraction of total equity (dry-powder floor). */
  cashFloorPct: Number(process.env.CASH_FLOOR_PCT ?? 0.05),
  /**
   * Optional protective exits, checked BEFORE the LLM each tick. 0 disables.
   * stopLoss/takeProfit are measured against a position's weighted avg cost.
   */
  stopLossPct: Number(process.env.STOP_LOSS_PCT ?? 0),
  takeProfitPct: Number(process.env.TAKE_PROFIT_PCT ?? 0),
  /** Fraction of a position a TRIM (or take-profit) sells. */
  trimFraction: Number(process.env.TRIM_FRACTION ?? 0.34),

  /** ── Pomerene trajectory cache ─────────────────────────────────────── */

  /**
   * Off by default: shadow runs found 10% of cached decisions wrong (see README).
   * Turn on per run with `--cache`, or by setting BACKTEST_CACHE=on. When off, every tick hits
   * the live LLM — the honest baseline the savings are measured against.
   */
  cacheEnabled: (process.env.BACKTEST_CACHE ?? 'off').toLowerCase() === 'on',

  /** Local file paths (kept out of git — regenerated per run). */
  dataDir: 'data',
  brokerDbUrl: 'file:./broker.db',
} as const

/** The Claude model that powers the portfolio agent. */
export const MODEL_ID = 'claude-sonnet-4-6'

/**
 * Sonnet 4.6 list pricing, USD per 1M tokens. Used to turn token usage into
 * the dollar figure that headlines the Pomerene savings report.
 */
export const PRICING = {
  inputPerMillion: 3.0,
  outputPerMillion: 15.0,
} as const

/** Measured average per live decision (150 decisions, 2026-12). For estimates before a run. */
export const AVG_DECISION_USD = 0.0122

/** Cost in USD for a single agent call given its token usage. */
export function estimateCostUsd(inputTokens: number, outputTokens: number): number {
  return (
    (inputTokens / 1_000_000) * PRICING.inputPerMillion +
    (outputTokens / 1_000_000) * PRICING.outputPerMillion
  )
}
