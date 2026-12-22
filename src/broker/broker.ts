import { createClient, type Client } from '@libsql/client'
import { config } from '../config.js'

/**
 * Local SQLite (via libsql) virtual broker for a multi-asset portfolio. Holds
 * cash + one row per held symbol (weighted average cost basis) plus an
 * append-only trade log. SQLite keeps broker state at ~zero latency so it never
 * muddies the Pomerene latency benchmark.
 *
 * The broker is purely mechanical: it executes the orders it's told to. All
 * sizing and risk decisions live in risk.ts.
 */

export type Holding = {
  symbol: string
  shares: number
  avgCost: number
}

export type Portfolio = {
  cash: number
  currentDate: string
  holdings: Holding[]
}

let db: Client | null = null

function client(): Client {
  if (!db) db = createClient({ url: config.brokerDbUrl })
  return db
}

/** Create tables and reset the portfolio to its starting state. */
export async function initBroker(startingCash: number): Promise<void> {
  const c = client()
  await c.batch(
    [
      `CREATE TABLE IF NOT EXISTS account (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         cash REAL NOT NULL,
         current_date TEXT NOT NULL
       )`,
      `CREATE TABLE IF NOT EXISTS holdings (
         symbol TEXT PRIMARY KEY,
         shares REAL NOT NULL,
         avg_cost REAL NOT NULL
       )`,
      `CREATE TABLE IF NOT EXISTS trades (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         date TEXT NOT NULL,
         symbol TEXT NOT NULL,
         action TEXT NOT NULL,
         shares REAL NOT NULL,
         price REAL NOT NULL,
         cash_delta REAL NOT NULL
       )`,
      'DELETE FROM account',
      'DELETE FROM holdings',
      'DELETE FROM trades',
      {
        sql: `INSERT INTO account (id, cash, current_date) VALUES (1, ?, '')`,
        args: [startingCash],
      },
    ],
    'write',
  )
}

export async function getPortfolio(): Promise<Portfolio> {
  const c = client()
  const acct = await c.execute('SELECT cash, current_date FROM account WHERE id = 1')
  const row = acct.rows[0]
  if (!row) throw new Error('Broker not initialized — call initBroker() first.')

  const held = await c.execute('SELECT symbol, shares, avg_cost FROM holdings WHERE shares > 0 ORDER BY symbol')
  const holdings: Holding[] = held.rows.map((r) => ({
    symbol: String(r.symbol),
    shares: Number(r.shares),
    avgCost: Number(r.avg_cost),
  }))

  return { cash: Number(row.cash), currentDate: String(row.current_date), holdings }
}

export async function getHolding(symbol: string): Promise<Holding | null> {
  const res = await client().execute({
    sql: 'SELECT symbol, shares, avg_cost FROM holdings WHERE symbol = ?',
    args: [symbol],
  })
  const r = res.rows[0]
  if (!r || Number(r.shares) <= 0) return null
  return { symbol: String(r.symbol), shares: Number(r.shares), avgCost: Number(r.avg_cost) }
}

export async function setDate(date: string): Promise<void> {
  await client().execute({ sql: 'UPDATE account SET current_date = ? WHERE id = 1', args: [date] })
}

/**
 * Buy up to `dollars` worth of `symbol` at `price`. If cash is short, spends
 * what remains. Updates the weighted average cost basis. Returns the trade
 * actually executed (0 shares if nothing could be bought).
 */
export async function buy(
  date: string,
  symbol: string,
  price: number,
  dollars: number,
): Promise<{ shares: number; cost: number }> {
  const c = client()
  const port = await getPortfolio()
  const spend = Math.min(dollars, port.cash)
  if (spend <= 0 || price <= 0) return { shares: 0, cost: 0 }

  const existing = port.holdings.find((h) => h.symbol === symbol)
  const sharesBought = spend / price
  const prevShares = existing?.shares ?? 0
  const prevAvg = existing?.avgCost ?? 0
  const newShares = prevShares + sharesBought
  const newAvgCost = (prevShares * prevAvg + sharesBought * price) / newShares

  await c.batch(
    [
      {
        sql: `INSERT INTO holdings (symbol, shares, avg_cost) VALUES (?, ?, ?)
              ON CONFLICT(symbol) DO UPDATE SET shares = excluded.shares, avg_cost = excluded.avg_cost`,
        args: [symbol, newShares, newAvgCost],
      },
      { sql: 'UPDATE account SET cash = ? WHERE id = 1', args: [port.cash - spend] },
      {
        sql: `INSERT INTO trades (date, symbol, action, shares, price, cash_delta)
              VALUES (?, ?, 'BUY', ?, ?, ?)`,
        args: [date, symbol, sharesBought, price, -spend],
      },
    ],
    'write',
  )

  return { shares: sharesBought, cost: spend }
}

/**
 * Sell `shares` of `symbol` at `price`. Clamps to the position size. Removes the
 * holding row when fully liquidated. Returns the proceeds.
 */
export async function sell(
  date: string,
  symbol: string,
  price: number,
  shares: number,
): Promise<{ shares: number; proceeds: number }> {
  const c = client()
  const port = await getPortfolio()
  const existing = port.holdings.find((h) => h.symbol === symbol)
  if (!existing || price <= 0) return { shares: 0, proceeds: 0 }

  const sharesSold = Math.min(shares, existing.shares)
  if (sharesSold <= 0) return { shares: 0, proceeds: 0 }

  const proceeds = sharesSold * price
  const remaining = existing.shares - sharesSold

  const holdingOp =
    remaining > 1e-9
      ? { sql: 'UPDATE holdings SET shares = ? WHERE symbol = ?', args: [remaining, symbol] }
      : { sql: 'DELETE FROM holdings WHERE symbol = ?', args: [symbol] }

  await c.batch(
    [
      holdingOp,
      { sql: 'UPDATE account SET cash = ? WHERE id = 1', args: [port.cash + proceeds] },
      {
        sql: `INSERT INTO trades (date, symbol, action, shares, price, cash_delta)
              VALUES (?, ?, 'SELL', ?, ?, ?)`,
        args: [date, symbol, sharesSold, price, proceeds],
      },
    ],
    'write',
  )

  return { shares: sharesSold, proceeds }
}

/** Total portfolio value: cash + every holding marked at today's `prices`. */
export function equity(port: Portfolio, prices: Record<string, number>): number {
  let total = port.cash
  for (const h of port.holdings) {
    const px = prices[h.symbol]
    if (px != null) total += h.shares * px
  }
  return total
}

export async function tradeCount(): Promise<number> {
  const res = await client().execute('SELECT COUNT(*) AS n FROM trades')
  return Number(res.rows[0]?.n ?? 0)
}

export async function close(): Promise<void> {
  db?.close()
  db = null
}
