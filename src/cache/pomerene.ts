import { wrapAgent, type ShadowOptions } from '@pomerene/sdk'
import {
  Pomerene,
  InMemoryTrajectoryStore,
  MetricsCounter,
  type CacheMetrics,
  type ReplayResult,
} from '@pomerene/core'
import { estimateCostUsd } from '../config.js'
import type { EvalInput, EvalResult, Decision } from '../agent/tradingAgent.js'
import { cacheKey, situationOf } from './situation.js'

/**
 * Pomerene around the portfolio agent. The first time the model decides in a
 * given situation (see situation.ts) the decision is cached; later days in the
 * same situation reuse it.
 *
 * Exact matches only. Similarity search is wrong for keys like these: with real
 * OpenAI embeddings, 95% of *different* situations for one ticker score above
 * the default 0.85 threshold ("oversold, below trend" vs "overbought, above
 * trend" = 0.956), so an oversold BUY would answer an overbought day.
 */
const EXACT_ONLY = 2 // cosine similarity never exceeds 1, so no fuzzy match can pass

export type TradingCache = {
  /** Drop-in replacement for `evaluate` that consults the cache first. */
  evaluate: (input: EvalInput) => Promise<EvalResult>
  /** Authoritative hit/miss/savings snapshot from Pomerene. */
  metrics: () => CacheMetrics
}

export function createTradingCache(
  rawEvaluate: (input: EvalInput) => Promise<EvalResult>,
  options: {
    /** Fires once per decision with the lookup outcome. */
    onResult?: (result: ReplayResult, input: EvalInput) => void
    /** Measure only: the model decides every time and nothing is served. */
    onShadow?: ShadowOptions<EvalInput, EvalResult>['onReport']
  } = {},
): TradingCache {
  const metrics = new MetricsCounter()
  const cache = new Pomerene({
    store: new InMemoryTrajectoryStore(),
    metrics,
    useL2Replay: false,
    goalSimilarityThreshold: EXACT_ONLY,
    // Never compared, because of EXACT_ONLY; Pomerene requires an embedder.
    embedder: { model: 'none', embed: async (texts) => texts.map(() => [1]) },
  })

  const evaluate = wrapAgent<EvalInput, EvalResult>(rawEvaluate, {
    cache,
    extractGoal: (input) => cacheKey(situationOf(input)),
    extractContext: () => ({}), // everything that matters is in the key
    // A hit costs no tokens.
    toOutput: (cached): EvalResult => ({
      decision: (JSON.parse(cached.outcome) as EvalResult).decision as Decision,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }),
    estimateCost: ({ usage }) => ({
      promptTokens: usage.inputTokens,
      completionTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      estimatedUsd: estimateCostUsd(usage.inputTokens, usage.outputTokens),
    }),
    onResult: options.onResult,
    ...(options.onShadow && {
      shadow: {
        onReport: options.onShadow,
        // Conviction and rationale vary run to run; the action is the decision.
        isSame: (cached, live) => cached.decision.action === live.decision.action,
      },
    }),
  })

  return { evaluate, metrics: () => metrics.snapshot() }
}
