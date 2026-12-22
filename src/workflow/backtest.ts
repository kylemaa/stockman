import { AVG_DECISION_USD, config, estimateCostUsd } from '../config.js'
import { loadOrIngest, unionDates, type Bar } from '../data/ingest.js'
import {
  initBroker,
  setDate,
  getPortfolio,
  getHolding,
  equity,
  tradeCount,
  close as closeBroker,
} from '../broker/broker.js'
import { evaluate, type EvalInput, type Decision, type PositionContext } from '../agent/tradingAgent.js'
import { applyDecision, protectiveExit, type ExecutedOrder } from '../risk.js'
import { createTradingCache } from '../cache/pomerene.js'
import { situationOf } from '../cache/situation.js'
import { openShadowLog, readShadowLog, type ShadowRow } from './shadow-log.js'
import { printReport } from './shadow-report.js'

/**
 * The deterministic tick loop. Walks the union of trading days, and for each
 * symbol with enough history asks Claude (or the Pomerene cache) what to do,
 * then executes the decision through the risk layer. Everything except the
 * single LLM call is deterministic. A cached run can still trade differently
 * from a `--no-cache` run, because one cached decision stands in for every
 * similar day; `--shadow` measures how often that decision would be wrong.
 */

/** Runs estimated above this need --yes. */
const CONFIRM_ABOVE_USD = 5

type CliOpts = { yes: boolean; useCache: boolean; shadow: boolean; repeatEvery: number; maxDays: number | null }

function parseArgs(argv: string[]): CliOpts {
  let useCache = config.cacheEnabled
  let maxDays: number | null = null
  let shadow = false
  let yes = false
  let repeatEvery = 5
  for (const arg of argv) {
    if (arg === '--no-cache') useCache = false
    else if (arg === '--cache') useCache = true
    else if (arg === '--shadow') shadow = true
    else if (arg === '--yes') yes = true
    else if (arg.startsWith('--repeat-every=')) repeatEvery = Number(arg.slice('--repeat-every='.length))
    else if (arg.startsWith('--days=')) maxDays = Number(arg.slice('--days='.length))
  }
  return { yes, useCache, shadow, repeatEvery, maxDays }
}

/** Per-symbol precomputed series for O(1) date lookups. */
type Series = { bars: Bar[]; closes: number[]; idxByDate: Map<string, number> }

function buildSeries(data: Record<string, Bar[]>): Record<string, Series> {
  const out: Record<string, Series> = {}
  for (const [symbol, bars] of Object.entries(data)) {
    const idxByDate = new Map<string, number>()
    bars.forEach((b, i) => idxByDate.set(b.date, i))
    out[symbol] = { bars, closes: bars.map((b) => b.close), idxByDate }
  }
  return out
}

function fmtUsd(n: number): string {
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
}
function fmtPct(n: number): string {
  return `${(n * 100).toFixed(1)}%`
}

async function run(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2))
  const t0 = Date.now()

  console.log('═'.repeat(64))
  console.log(' Pomerene Portfolio Backtest')
  console.log('═'.repeat(64))
  console.log(` Universe : ${config.symbols.join(', ')}`)
  console.log(` Period   : ${config.startDate} → ${config.endDate}`)
  console.log(` Capital  : ${fmtUsd(config.startingCash)}`)
  console.log(` Cache    : ${opts.shadow ? 'SHADOW (measured, never served)' : opts.useCache ? 'ON (Pomerene)' : 'OFF (baseline)'}`)
  console.log('─'.repeat(64))

  const data = await loadOrIngest(config.symbols, config.startDate, config.endDate)
  const series = buildSeries(data)
  let dates = unionDates(data)
  if (opts.maxDays != null) dates = dates.slice(-opts.maxDays)

  if (!opts.useCache || opts.shadow) {
    const warmup = opts.maxDays == null ? config.smaPeriod + 1 : 0
    const repeats = opts.shadow && opts.repeatEvery > 0 ? 1 + 1 / opts.repeatEvery : 1
    const estimate = (dates.length - warmup) * config.symbols.length * repeats * AVG_DECISION_USD
    console.log(` Estimated cost: about ${estimate.toFixed(2)} USD, every decision is live`)
    if (estimate > CONFIRM_ABOVE_USD && !opts.yes) {
      console.log(' Stopped before spending anything. Add --yes to run it, or --days=30 for a short run.')
      return
    }
  }

  await initBroker(config.startingCash)

  // Token/cost + cache accounting.
  let inTok = 0
  let outTok = 0
  let liveCalls = 0
  let cachedCalls = 0

  // Choose the decision function: cached wrapper or the raw live agent.
  const cache = opts.useCache && !opts.shadow
    ? createTradingCache(evaluate, {
        onResult: (res) => {
          if (res.level === 'miss') liveCalls++
          else cachedCalls++
        },
      })
    : null

  // Shadow: the model decides every time; the log records what the cache would have done.
  const log = opts.shadow ? openShadowLog() : null
  const rows: ShadowRow[] = []
  const shadow = opts.shadow
    ? createTradingCache(evaluate, {
        onShadow: (r, input) => {
          rows.push({
            date: input.date,
            situation: situationOf(input),
            live: r.live.decision,
            costUsd: estimateCostUsd(r.live.usage.inputTokens, r.live.usage.outputTokens),
            wouldServe: r.wouldServe,
            ...(r.cached && { cachedAction: r.cached.decision.action }),
            ...(r.error !== undefined && { error: String(r.error) }),
          })
        },
      })
    : null
  const decide = cache?.evaluate ?? shadow?.evaluate ?? evaluate

  const minHistory = config.smaPeriod + 1 // enough closes for SMA(50) + RSI(14)

  for (const date of dates) {
    await setDate(date)

    // Today's prices for every symbol that traded.
    const prices: Record<string, number> = {}
    for (const [symbol, s] of Object.entries(series)) {
      const i = s.idxByDate.get(date)
      if (i != null) prices[symbol] = s.bars[i].close
    }

    for (const symbol of config.symbols) {
      const s = series[symbol]
      const i = s?.idxByDate.get(date)
      if (s == null || i == null || i < minHistory) continue

      const price = s.bars[i].close
      const window = s.closes.slice(0, i + 1)

      // Portfolio state at this instant (mutates as we trade through the day).
      const port = await getPortfolio()
      const eq = equity(port, prices)
      const holding = await getHolding(symbol)

      // 1) Deterministic protective exits run BEFORE the LLM (free, no tokens).
      let decision: Decision | null = protectiveExit(holding, price)

      // 2) Otherwise ask Claude (or replay a cached trajectory).
      if (!decision) {
        const position: PositionContext = {
          shares: holding?.shares ?? 0,
          avgCost: holding?.avgCost ?? 0,
          unrealizedPct: holding && holding.avgCost > 0 ? price / holding.avgCost - 1 : 0,
          weightPct: eq > 0 ? ((holding?.shares ?? 0) * price) / eq : 0,
        }
        const input: EvalInput = { symbol, date, price, window, position, cashPct: eq > 0 ? port.cash / eq : 0 }
        // Sometimes ask twice, to learn how often the model disagrees with itself.
        // Safe to overlap: both calls set the same price window.
        const askTwice = log !== null && opts.repeatEvery > 0 && liveCalls % opts.repeatEvery === 0
        const [res, again] = await Promise.all([decide(input), askTwice ? evaluate(input) : null])
        decision = res.decision
        inTok += res.usage.inputTokens
        outTok += res.usage.outputTokens
        if (!cache) liveCalls++ // baseline: every call is live

        const row = rows.pop()
        if (log) {
          // An SDK without shadow support ignores the option and serves cached answers.
          if (!row) throw new Error('--shadow needs an @pomerene/sdk with shadow mode (0.4.0 or newer)')
          if (again) {
            inTok += again.usage.inputTokens
            outTok += again.usage.outputTokens
            row.repeat = again.decision.action
          }
          log.write(row)
        }
      }

      // 3) Execute through the risk/sizing layer.
      const order: ExecutedOrder = await applyDecision(date, symbol, price, decision, port.cash, eq, holding)
      if (order.side !== 'NONE') {
        const tag = order.cashDelta < 0 ? 'BUY ' : 'SELL'
        console.log(
          `  ${date}  ${tag} ${symbol.padEnd(5)} ${order.shares.toFixed(2)} @ ${fmtUsd(order.price)}` +
            `  (${order.note})  "${decision.rationale}"`,
        )
      }
    }
  }

  // ── Final report ────────────────────────────────────────────────────────
  const lastPrices: Record<string, number> = {}
  for (const [symbol, s] of Object.entries(series)) {
    const last = s.bars[s.bars.length - 1]
    if (last) lastPrices[symbol] = last.close
  }
  const finalPort = await getPortfolio()
  const finalEq = equity(finalPort, lastPrices)
  const ret = finalEq / config.startingCash - 1
  const trades = await tradeCount()

  console.log('─'.repeat(64))
  console.log(' Holdings')
  for (const h of finalPort.holdings) {
    const px = lastPrices[h.symbol] ?? 0
    const value = h.shares * px
    const pl = h.avgCost > 0 ? px / h.avgCost - 1 : 0
    console.log(
      `  ${h.symbol.padEnd(5)} ${h.shares.toFixed(2)} sh  ${fmtUsd(value)}  ` +
        `avg ${fmtUsd(h.avgCost)}  P/L ${fmtPct(pl)}`,
    )
  }
  console.log(`  Cash  ${fmtUsd(finalPort.cash)}`)

  console.log('─'.repeat(64))
  console.log(' Performance')
  console.log(`  Final equity : ${fmtUsd(finalEq)}`)
  console.log(`  Total return : ${fmtPct(ret)}`)
  console.log(`  Trades       : ${trades}`)

  console.log('─'.repeat(64))
  console.log(' Compute')
  const actualCost = estimateCostUsd(inTok, outTok)
  const decisions = liveCalls + cachedCalls
  console.log(`  Agent decisions : ${decisions}`)
  console.log(`  Live LLM calls  : ${liveCalls}`)
  console.log(`  Cache replays   : ${cachedCalls}`)
  console.log(`  Tokens (in/out) : ${inTok.toLocaleString()} / ${outTok.toLocaleString()}`)
  console.log(`  Actual cost     : ${actualCost.toFixed(4)} USD`)

  if (cache) {
    const m = cache.metrics()
    const baseline = actualCost + m.costSavedUsd
    const savedPct = baseline > 0 ? m.costSavedUsd / baseline : 0
    console.log(`  Cache hit rate  : ${fmtPct(m.hitRate)} (${m.l1} L1, ${m.l2} L2, ${m.miss} miss)`)
    console.log(`  Cost saved      : ${m.costSavedUsd.toFixed(4)} USD`)
    console.log(`  Est. baseline   : ${baseline.toFixed(4)} USD  →  ${fmtPct(savedPct)} cheaper with Pomerene`)
  }

  if (log) {
    console.log('─'.repeat(64))
    console.log(` Shadow (${log.path})`)
    printReport(readShadowLog(log.path))
  }

  console.log(`  Wall clock      : ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  console.log('═'.repeat(64))

  await closeBroker()
}

run().catch(async (err) => {
  console.error('Backtest failed:', err)
  await closeBroker().catch(() => {})
  process.exit(1)
})
