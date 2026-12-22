import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createTradingCache } from '../src/cache/pomerene.js'
import { cacheKey, situationOf, type Situation } from '../src/cache/situation.js'
import type { EvalInput, EvalResult } from '../src/agent/tradingAgent.js'

/** Closes that end in a steady run, so RSI and trend land where the test wants. */
function closes(dailyMove: number): number[] {
  const out = [100]
  for (let i = 1; i < 80; i++) out.push(out[i - 1] * (1 + (i > 50 ? dailyMove : i % 2 ? 0.01 : -0.0099)))
  return out
}

function inputs(): EvalInput[] {
  const out: EvalInput[] = []
  for (const symbol of ['AAPL', 'TSLA'])
    for (const move of [-0.01, 0, 0.01])
      for (const [shares, unrealizedPct, weightPct] of [[0, 0, 0], [5, 0, 0.1], [5, 0.3, 0.1], [5, -0.3, 0.1], [5, 0, 0.25]])
        for (const cashPct of [0.05, 0.5]) {
          const window = closes(move)
          out.push({ symbol, date: 'd', price: window.at(-1)!, window, position: { shares, avgCost: 1, unrealizedPct, weightPct }, cashPct })
        }
  return out
}

test('no situation is ever answered with a different situation\'s decision', async () => {
  let calls = 0
  const live = async (i: EvalInput): Promise<EvalResult> => {
    calls++
    return { decision: { action: 'HOLD', conviction: 0, rationale: cacheKey(situationOf(i)) }, usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 } }
  }
  const cache = createTradingCache(live)
  const all = inputs()
  const distinct = new Set(all.map((i) => cacheKey(situationOf(i)))).size
  assert.ok(distinct >= 40, `only ${distinct} distinct situations`)
  for (const pass of [1, 2])
    for (const i of all) assert.equal((await cache.evaluate(i)).decision.rationale, cacheKey(situationOf(i)), `pass ${pass}`)
  assert.equal(calls, distinct)
  assert.ok(cache.metrics().costSavedUsd > 0)
})

test('pairs from wrong-hits.json never share a cache key', () => {
  const pairs = JSON.parse(readFileSync(new URL('./wrong-hits.json', import.meta.url), 'utf8')) as { why: string; a: Situation; b: Situation }[]
  for (const { why, a, b } of pairs) assert.notEqual(cacheKey(a), cacheKey(b), why)
})
