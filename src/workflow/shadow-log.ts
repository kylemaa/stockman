import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Decision } from '../agent/tradingAgent.js'
import type { Situation } from '../cache/situation.js'

export const REPORTS_DIR = 'reports'

/** One live decision, with what the cache would have done. */
export type ShadowRow = {
  date: string
  situation: Situation
  live: Decision
  costUsd: number
  wouldServe: boolean
  cachedAction?: Decision['action']
  /** The model's second answer to the same question, on sampled days. */
  repeat?: Decision['action']
  error?: string
}

export function openShadowLog(): { path: string; write: (row: ShadowRow) => void } {
  mkdirSync(REPORTS_DIR, { recursive: true })
  const path = join(REPORTS_DIR, `shadow-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`)
  return { path, write: (row) => appendFileSync(path, JSON.stringify(row) + '\n') }
}

export function latestShadowLog(): string {
  const newest = readdirSync(REPORTS_DIR).filter((f) => /^shadow-.*\.jsonl$/.test(f)).sort().at(-1)
  if (!newest) throw new Error('No shadow log yet. Run: npm run backtest -- --shadow --days=30')
  return join(REPORTS_DIR, newest)
}

export function readShadowLog(path: string): ShadowRow[] {
  return readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as ShadowRow)
}
