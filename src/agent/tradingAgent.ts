import { Agent } from '@mastra/core/agent'
import { createTool } from '@mastra/core/tools'
import { anthropic } from '@ai-sdk/anthropic'
import { z } from 'zod'
import { MODEL_ID, config } from '../config.js'
import { rsi, sma } from '../indicators.js'

/**
 * The trailing close window for the symbol currently under evaluation. The tick
 * loop sets this immediately before each `evaluate()` call; the indicator tools
 * read it. This keeps the LLM from echoing 50+ floats into a tool call
 * (token-heavy and error-prone) — it only passes the period.
 *
 * Safe because the backtest is strictly sequential: one evaluation at a time,
 * never concurrent.
 */
let currentWindow: number[] = []

export function setCurrentWindow(closes: number[]): void {
  currentWindow = closes
}

const calculateRSI = createTool({
  id: 'calculate_rsi',
  description:
    "Relative Strength Index (RSI) over the current symbol's trailing close window. " +
    'RSI ranges 0–100; below ~30 is oversold, above ~70 is overbought.',
  inputSchema: z.object({
    period: z.number().int().positive().describe('Lookback period in days (use 14).'),
  }),
  outputSchema: z.object({ rsi: z.number().nullable() }),
  execute: async ({ period }) => ({ rsi: rsi(currentWindow, period) }),
})

const calculateSMA = createTool({
  id: 'calculate_sma',
  description:
    "Simple Moving Average (SMA) of the close over the current symbol's trailing window. " +
    'Compare against the current price to gauge trend.',
  inputSchema: z.object({
    period: z.number().int().positive().describe('Lookback period in days (use 50).'),
  }),
  outputSchema: z.object({ sma: z.number().nullable() }),
  execute: async ({ period }) => ({ sma: sma(currentWindow, period) }),
})

export const tradingAgent = new Agent({
  id: 'portfolio-agent',
  name: 'PortfolioAgent',
  instructions: `You are a disciplined portfolio manager running inside a historical backtest. Each day you evaluate ONE symbol at a time and decide what to do with it, given the rest of the portfolio's state.

You have two tools (always call both before deciding):
- calculate_rsi(period) — use period 14
- calculate_sma(period) — use period 50

You are given, for the symbol under review: today's price, your current position (shares, average cost, unrealized P&L %, and the % of total equity it represents), plus portfolio cash as a % of equity. Use these to manage risk and concentration, not just chart signals.

Choose exactly one action:
- BUY  — add to (or open) this position. Favor oversold RSI (below ~35) and/or price at or below the 50-day SMA. Avoid buying if this position is already a large share of equity or if cash is scarce.
- SELL — fully exit this position. Use when the thesis is broken: badly overbought after a large run, or you want to cut a loser.
- TRIM — take partial profits / reduce risk. Use when a position has run up a lot (large unrealized gain or very overbought) but you still want exposure, or when it has grown too concentrated.
- HOLD — do nothing for this symbol today. This is the right call most days.

Also output "conviction" from 0 to 1: how strongly you believe in the action. For BUY this scales position size (higher = larger buy, capped by risk limits). For HOLD use 0.

Be selective. Most days, for most symbols, the answer is HOLD. Keep the rationale to one short sentence.`,
  model: anthropic(MODEL_ID),
  tools: { calculateRSI, calculateSMA },
})

/** The strict, machine-readable decision the deterministic loop executes. */
export const DecisionSchema = z.object({
  action: z.enum(['BUY', 'SELL', 'TRIM', 'HOLD']),
  conviction: z.number().min(0).max(1),
  rationale: z.string(),
})
export type Decision = z.infer<typeof DecisionSchema>

/** Per-symbol portfolio context handed to the agent each tick. */
export type PositionContext = {
  shares: number
  avgCost: number
  /** Unrealized gain/loss as a fraction of cost (0.2 = +20%). 0 if no position. */
  unrealizedPct: number
  /** This position's market value as a fraction of total equity. */
  weightPct: number
}

export type EvalInput = {
  symbol: string
  date: string
  price: number
  /** Trailing close window ending at today (most recent last). */
  window: number[]
  position: PositionContext
  /** Portfolio cash as a fraction of total equity. */
  cashPct: number
}

export type EvalResult = {
  decision: Decision
  usage: { inputTokens: number; outputTokens: number; totalTokens: number }
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`
}

/**
 * Evaluate one symbol on one day. This is the unit of work Pomerene wraps — a
 * clean `(input) => Promise<output>` whose repetitive reasoning (flat,
 * mid-range names → HOLD) is what the trajectory cache short-circuits.
 */
export async function evaluate(input: EvalInput): Promise<EvalResult> {
  setCurrentWindow(input.window)

  const pos = input.position
  const positionLine =
    pos.shares > 0
      ? `You hold ${pos.shares.toFixed(2)} shares at avg cost $${pos.avgCost.toFixed(2)} ` +
        `(unrealized ${pct(pos.unrealizedPct)}, ${pct(pos.weightPct)} of equity).`
      : `You hold no position in ${input.symbol}.`

  const prompt = `Symbol: ${input.symbol}
Date: ${input.date}
Current price: $${input.price.toFixed(2)}
${positionLine}
Portfolio cash: ${pct(input.cashPct)} of equity.

Use your tools to compute the ${config.rsiPeriod}-day RSI and ${config.smaPeriod}-day SMA, then return your decision.`

  const res = await tradingAgent.generate(prompt, {
    structuredOutput: { schema: DecisionSchema },
  })

  const usage = res.usage ?? {}
  return {
    decision: res.object as Decision,
    usage: {
      inputTokens: Number(usage.inputTokens ?? 0),
      outputTokens: Number(usage.outputTokens ?? 0),
      totalTokens: Number(usage.totalTokens ?? 0),
    },
  }
}
