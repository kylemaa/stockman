import { cacheKey } from '../cache/situation.js'
import { latestShadowLog, readShadowLog, type ShadowRow } from './shadow-log.js'

/**
 * Replays a shadow log against the CURRENT cacheKey. No model calls, so a new
 * key can be tried against past decisions for free: edit situation.ts, rerun.
 */
export function replay(rows: ShadowRow[]) {
  const stored = new Map<string, ShadowRow>()
  const wrong: { key: string; cached: ShadowRow; live: ShadowRow }[] = []
  let hits = 0
  let savedUsd = 0
  for (const row of rows) {
    const key = cacheKey(row.situation)
    const cached = stored.get(key)
    if (!cached) {
      stored.set(key, row)
      continue
    }
    hits++
    savedUsd += row.costUsd
    if (cached.live.action !== row.live.action) wrong.push({ key, cached, live: row })
  }
  const repeats = rows.filter((r) => r.repeat)
  return {
    decisions: rows.length,
    keys: stored.size,
    hits,
    wrong,
    savedUsd,
    totalUsd: rows.reduce((sum, r) => sum + r.costUsd, 0),
    repeats: repeats.length,
    selfDisagreed: repeats.filter((r) => r.repeat !== r.live.action).length,
  }
}

const share = (n: number, of: number) => (of ? `${n}/${of} (${((100 * n) / of).toFixed(1)}%)` : 'n/a')
const describe = (r: ShadowRow) => {
  const s = r.situation
  const pct = (x: number | null) => (x == null ? 'na' : `${(100 * x).toFixed(1)}%`)
  return `${r.date} ${r.live.action.padEnd(4)} rsi ${s.rsi?.toFixed(0)} vsSma ${pct(s.vsSma)} pl ${pct(s.unrealizedPct)} weight ${pct(s.weightPct)} cash ${pct(s.cashPct)}`
}

export function printReport(rows: ShadowRow[]): void {
  const r = replay(rows)
  const actions: Record<string, number> = {}
  for (const row of rows) actions[row.live.action] = (actions[row.live.action] ?? 0) + 1

  console.log(`  Live decisions    : ${r.decisions}  ${JSON.stringify(actions)}`)
  console.log(`  Would-be hits     : ${share(r.hits, r.decisions)}, from ${r.keys} situations`)
  console.log(`  Wrong action      : ${share(r.wrong.length, r.hits)}`)
  console.log(`  Model vs itself   : disagreed ${share(r.selfDisagreed, r.repeats)} when asked twice`)
  console.log(`  Would save        : ${r.savedUsd.toFixed(4)} of ${r.totalUsd.toFixed(4)} USD`)
  const errors = rows.filter((row) => row.error).length
  if (errors) console.log(`  Cache errors      : ${errors}`)
  for (const w of r.wrong) {
    console.log(`\n  ${w.key}\n    cached ${describe(w.cached)}\n    live   ${describe(w.live)}`)
  }
}

if (process.argv[1]?.endsWith('shadow-report.ts')) {
  const path = process.argv[2] ?? latestShadowLog()
  console.log(` ${path}`)
  printReport(readShadowLog(path))
}
