import { config } from './config.js'
import { buy, sell, type Holding } from './broker/broker.js'
import type { Decision } from './agent/tradingAgent.js'

/**
 * The risk/sizing layer. It sits between the agent's qualitative decision and
 * the mechanical broker, and it owns every hard rule the LLM is NOT trusted
 * with: position caps, the cash floor, and protective exits. All of it is
 * deterministic so a cache hit and a live LLM call produce identical portfolio
 * state.
 */

export type ExecutedOrder = {
  symbol: string
  side: 'BUY' | 'SELL' | 'NONE'
  shares: number
  price: number
  /** Cash spent (negative) or received (positive). */
  cashDelta: number
  note: string
}

const NONE = (symbol: string, price: number, note: string): ExecutedOrder => ({
  symbol,
  side: 'NONE',
  shares: 0,
  price,
  cashDelta: 0,
  note,
})

/**
 * Deterministic protective exit, evaluated BEFORE the LLM each tick. If a
 * position breaches its stop-loss or take-profit, we act mechanically and skip
 * the (cacheable) LLM call entirely. Returns the synthetic decision to apply,
 * or null if no rule fires / both disabled.
 */
export function protectiveExit(holding: Holding | null, price: number): Decision | null {
  if (!holding || holding.shares <= 0 || holding.avgCost <= 0) return null
  const unrealized = price / holding.avgCost - 1

  if (config.stopLossPct > 0 && unrealized <= -config.stopLossPct) {
    return { action: 'SELL', conviction: 1, rationale: `Stop-loss: ${(unrealized * 100).toFixed(1)}%` }
  }
  if (config.takeProfitPct > 0 && unrealized >= config.takeProfitPct) {
    return { action: 'TRIM', conviction: 1, rationale: `Take-profit: +${(unrealized * 100).toFixed(1)}%` }
  }
  return null
}

/**
 * Size and execute a decision against the broker, enforcing the cash floor and
 * the max-position cap. `equity` is total portfolio value marked at today's
 * prices; `cash` and `holding` are the live state for this symbol.
 */
export async function applyDecision(
  date: string,
  symbol: string,
  price: number,
  decision: Decision,
  cash: number,
  equity: number,
  holding: Holding | null,
): Promise<ExecutedOrder> {
  const positionValue = (holding?.shares ?? 0) * price

  switch (decision.action) {
    case 'HOLD':
      return NONE(symbol, price, 'hold')

    case 'SELL': {
      if (!holding || holding.shares <= 0) return NONE(symbol, price, 'sell: no position')
      const { shares, proceeds } = await sell(date, symbol, price, holding.shares)
      return { symbol, side: 'SELL', shares, price, cashDelta: proceeds, note: 'exit' }
    }

    case 'TRIM': {
      if (!holding || holding.shares <= 0) return NONE(symbol, price, 'trim: no position')
      const { shares, proceeds } = await sell(date, symbol, price, holding.shares * config.trimFraction)
      return { symbol, side: 'SELL', shares, price, cashDelta: proceeds, note: 'trim' }
    }

    case 'BUY': {
      // Conviction scales size from 1x (conviction 0) to 2x (conviction 1).
      const desired = config.baseTradeUsd * (1 + decision.conviction)

      // Cap 1: don't let this position exceed maxPositionPct of equity.
      const roomToCap = config.maxPositionPct * equity - positionValue
      // Cap 2: keep cash above the dry-powder floor.
      const spendableCash = cash - config.cashFloorPct * equity

      const dollars = Math.min(desired, roomToCap, spendableCash)
      if (dollars <= 0) {
        const why = roomToCap <= 0 ? 'at position cap' : 'cash floor'
        return NONE(symbol, price, `buy blocked (${why})`)
      }

      const { shares, cost } = await buy(date, symbol, price, dollars)
      if (shares <= 0) return NONE(symbol, price, 'buy: nothing filled')
      return { symbol, side: 'BUY', shares, price, cashDelta: -cost, note: 'add' }
    }
  }
}
