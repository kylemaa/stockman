/**
 * Pure, deterministic technical indicators. No LLM, no I/O — given the same
 * closes they always return the same number, which is exactly what we want for
 * a reproducible backtest. The TradingAgent calls these via Mastra tools.
 */

/** Simple Moving Average of the last `period` closes. Returns null if short. */
export function sma(closes: number[], period: number): number | null {
  if (closes.length < period) return null
  const window = closes.slice(-period)
  const sum = window.reduce((a, b) => a + b, 0)
  return sum / period
}

/**
 * Wilder's RSI over `period` closes (the classic 14-day default).
 * Returns a value in [0, 100], or null if there aren't enough closes.
 *
 * Uses Wilder's smoothing (the standard) rather than a simple average of
 * gains/losses, so results match what charting tools report.
 */
export function rsi(closes: number[], period: number): number | null {
  if (closes.length < period + 1) return null

  // Seed with the first `period` changes.
  let gainSum = 0
  let lossSum = 0
  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1]
    if (change >= 0) gainSum += change
    else lossSum -= change
  }
  let avgGain = gainSum / period
  let avgLoss = lossSum / period

  // Wilder-smooth across the remaining changes.
  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1]
    const gain = change >= 0 ? change : 0
    const loss = change < 0 ? -change : 0
    avgGain = (avgGain * (period - 1) + gain) / period
    avgLoss = (avgLoss * (period - 1) + loss) / period
  }

  if (avgLoss === 0) return 100
  const rs = avgGain / avgLoss
  return 100 - 100 / (1 + rs)
}
