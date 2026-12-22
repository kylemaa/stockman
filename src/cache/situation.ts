import { config } from '../config.js'
import { rsi, sma } from '../indicators.js'
import type { EvalInput } from '../agent/tradingAgent.js'

/**
 * The numbers a decision depends on, small enough to log. Shadow logs and test
 * cases store these, so a new `cacheKey` can be judged against old decisions
 * without calling the model again.
 */
export type Situation = {
  symbol: string
  rsi: number | null
  /** Price relative to its SMA: 0.02 = 2% above. */
  vsSma: number | null
  shares: number
  unrealizedPct: number
  weightPct: number
  cashPct: number
}

export function situationOf(input: EvalInput): Situation {
  const s = sma(input.window, config.smaPeriod)
  const { shares, unrealizedPct, weightPct } = input.position
  return {
    symbol: input.symbol,
    rsi: rsi(input.window, config.rsiPeriod),
    vsSma: s == null ? null : input.price / s - 1,
    shares,
    unrealizedPct,
    weightPct,
    cashPct: input.cashPct,
  }
}

/**
 * Two situations with the same key share one cached decision, so anything that
 * should change the decision must change the key. When a shadow run shows a key
 * mixing situations that deserve different answers, split it here and add the
 * pair to test/wrong-hits.json.
 */
export function cacheKey(s: Situation): string {
  const rsiB = s.rsi == null ? 'na' : s.rsi < 35 ? 'oversold' : s.rsi > 70 ? 'overbought' : 'neutral'
  const trendB = s.vsSma == null ? 'na' : s.vsSma < -0.02 ? 'below' : s.vsSma > 0.02 ? 'above' : 'at'
  const posB =
    s.shares <= 0
      ? 'flat'
      : s.weightPct >= config.maxPositionPct * 0.9
        ? 'capped'
        : s.unrealizedPct >= 0.15
          ? 'winner'
          : s.unrealizedPct <= -0.1
            ? 'loser'
            : 'holding'
  const cashB = s.cashPct <= config.cashFloorPct * 1.5 ? 'low' : 'ok'
  return `${s.symbol} rsi:${rsiB} trend:${trendB} pos:${posB} cash:${cashB}`
}
