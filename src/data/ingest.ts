import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import YahooFinance from 'yahoo-finance2'
import { config } from '../config.js'

// The default export's static methods are deprecated (typed `never`); the
// supported shape is an instance.
const yahooFinance = new YahooFinance()

/**
 * One daily OHLCV bar, normalized to the shape the backtest loop consumes.
 * `date` is an ISO YYYY-MM-DD string so the cache file is human-readable and
 * the loop never has to deal with Date objects / timezones.
 */
export type Bar = {
  date: string
  open: number
  high: number
  low: number
  close: number
  volume: number
}

export function dataPath(symbol: string): string {
  return join(config.dataDir, `${symbol}.json`)
}

/** Download daily bars for one symbol and cache them to data/<symbol>.json. */
export async function ingestSymbol(
  symbol: string,
  startDate: string,
  endDate: string,
): Promise<Bar[]> {
  const result = await yahooFinance.chart(symbol, {
    period1: startDate,
    period2: endDate,
    interval: '1d',
    return: 'array',
  })

  const bars: Bar[] = result.quotes
    // Drop any partial rows Yahoo occasionally returns (nulls on holidays etc.)
    .filter((q) => q.close != null && q.open != null && q.high != null && q.low != null)
    .map((q) => ({
      date: q.date.toISOString().slice(0, 10),
      open: q.open as number,
      high: q.high as number,
      low: q.low as number,
      close: q.close as number,
      volume: (q.volume as number) ?? 0,
    }))

  if (bars.length === 0) {
    throw new Error(`No bars returned for ${symbol}. Check the ticker and date range.`)
  }

  await mkdir(config.dataDir, { recursive: true })
  await writeFile(dataPath(symbol), JSON.stringify(bars, null, 2))
  console.log(`  ${symbol}: ${bars.length} bars (${bars[0].date} … ${bars[bars.length - 1].date})`)
  return bars
}

/** Ingest every symbol in the universe. No API key required. */
export async function ingestAll(
  symbols: string[],
  startDate: string,
  endDate: string,
): Promise<Record<string, Bar[]>> {
  console.log(`Fetching ${symbols.length} symbols ${startDate} → ${endDate} from Yahoo Finance...`)
  const out: Record<string, Bar[]> = {}
  for (const symbol of symbols) {
    out[symbol] = await ingestSymbol(symbol, startDate, endDate)
  }
  return out
}

/**
 * Load cached bars for `symbols`, ingesting any that are missing. Returns a
 * per-symbol map. The backtest loop calls this so a fresh clone "just works".
 */
export async function loadOrIngest(
  symbols: string[],
  startDate: string,
  endDate: string,
): Promise<Record<string, Bar[]>> {
  const out: Record<string, Bar[]> = {}
  const missing: string[] = []
  for (const symbol of symbols) {
    try {
      out[symbol] = JSON.parse(await readFile(dataPath(symbol), 'utf8')) as Bar[]
    } catch {
      missing.push(symbol)
    }
  }
  if (missing.length > 0) {
    const fetched = await ingestAll(missing, startDate, endDate)
    Object.assign(out, fetched)
  }
  return out
}

/**
 * Build the sorted union of trading dates across all symbols. Some tickers have
 * gaps (IPOs, halts); the loop visits every date any symbol traded and simply
 * skips symbols with no bar that day.
 */
export function unionDates(data: Record<string, Bar[]>): string[] {
  const set = new Set<string>()
  for (const bars of Object.values(data)) for (const b of bars) set.add(b.date)
  return [...set].sort()
}

// Run directly: `npm run ingest`
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('ingest.ts')) {
  ingestAll(config.symbols, config.startDate, config.endDate).catch((err) => {
    console.error('Ingestion failed:', err)
    process.exit(1)
  })
}
