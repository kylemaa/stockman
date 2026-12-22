# Stockman

**An open-source, local backtesting engine where Claude manages a stock portfolio — accelerated by the [Pomerene](https://www.npmjs.com/package/@pomerene/sdk) trajectory cache.**

Stockman walks day-by-day through years of real market history and asks a Claude agent what to do with each ticker in a universe: **BUY**, **SELL**, **TRIM**, or **HOLD**. Every decision is sized and risk-checked by deterministic code and executed against a local virtual broker. Because an agent's reasoning over a long backtest is *enormously* repetitive ("oversold and below the 50-day average → buy" recurs thousands of times), Stockman wraps the agent in Pomerene's trajectory cache and replays those decisions for near-zero tokens and latency — then prints exactly how much it saved.

> ⚠️ **Not financial advice.** This is a research/education tool. Decisions come from a language model reasoning over two technical indicators; it is not a trading system and makes no claim of profitability.

---

## What it does

- 🧠 **Claude as portfolio manager** — a [Mastra](https://mastra.ai) agent decides BUY / SELL / TRIM / HOLD per symbol, with portfolio context (current weight, unrealized P/L, cash level).
- 📊 **Real data, fully offline after first run** — 5y of daily OHLCV from Yahoo Finance (no API key), cached to JSON.
- 🏦 **Deterministic virtual broker** — local SQLite (libsql); multi-position with weighted average cost basis, append-only trade log.
- 🛡️ **Risk layer the LLM can't override** — max position size, cash floor, and optional stop-loss / take-profit, all enforced in code.
- ⚡ **Pomerene trajectory cache (default-on)** — replays repeated reasoning for ~0 tokens; `--no-cache` runs the honest baseline.
- 💸 **Savings report** — every run prints return, trades, tokens, cost, cache hit-rate, and dollars saved vs. baseline.

## How it works

```
data/<SYM>.json ──┐
 (Yahoo, cached)   │   for each trading day, for each symbol:
config.ts ────────┤      ┌─────────────────────────────────────────────┐
 (universe,        │      │ 1. protective exits (stop/take-profit)  ◄─ deterministic, no LLM
  risk limits) ────┘      │ 2. evaluate(symbol, price, position) ──► Claude  ◄─ wrapped by Pomerene
                          │ 3. risk layer sizes the order (caps, cash floor)
                          │ 4. broker.buy()/sell()  ──► SQLite
                          └─────────────────────────────────────────────┘
                                         │
                          token usage ──► savings report
```

The unit Pomerene caches is `evaluate(input)` — one symbol on one day. Its **goal** is a *discretized* view of the situation (RSI regime × price-vs-SMA trend × position state × cash level). Identical buckets hash to the same key, so the first time Claude reasons through a given situation it's cached, and every later match is replayed for free. Only identical buckets match; similarity search is off, because embeddings can't tell "oversold" from "overbought" in keys like these.

A cached run can still trade differently from a `--no-cache` run: one cached decision stands in for every similar day, and the model doesn't always agree with itself. Shadow mode measures how often that matters.

## Shadow mode: check the cache before trusting it

```bash
npm run backtest -- --shadow --days=30   # Claude decides every time; logs what the cache would have done
npm run shadow:report                    # free: replays the latest log against the current cache key
npm test                                 # free: wrong matches found so far must never come back
```

The loop: run shadow, read the wrong actions, split the bucket that mixed them up in `src/cache/situation.ts`, add the pair to `test/wrong-hits.json`, and rerun the report. Every fifth decision is asked twice (`--repeat-every=N`, 0 to disable) to show how often the model disagrees with itself. Shadow runs cost full price, plus those repeats.

Shadow mode needs an `@pomerene/sdk` newer than 0.3.0.

### Measured result: not accurate enough to serve yet

30 trading days to 2026-05-29, 5 tickers, 150 live decisions, $2.19:

| Matching | Would-be hits | Wrong action | Wrong on days Claude traded |
|---|---|---|---|
| Similarity, OpenAI embeddings (old) | 145/150 | 25 (17%) | 25 of 25 |
| Exact situation (current) | 130/150 | 13 (10%) | 9 of 20 |
| Always HOLD, no model at all | 150/150 | 25 (17%) | 25 of 25 |

- **The old cache did no better than answering HOLD every time.** Savings reported by those runs mean nothing.
- **Finer buckets didn't help.** Four finer keys, replayed on the same log, were wrong on 11–16% of hits.
- Claude agreed with itself on all 30 questions asked twice, but only 2 of those were BUYs, and 8 of the 13 misses were a BUY answered with HOLD.

So a cached run is good for testing the plumbing cheaply, not for judging the strategy. Use `--no-cache` for returns. This is one month in a rising market; other periods may differ.

## Quickstart

Requires **Node ≥ 22.13** (Mastra + yahoo-finance2 require Node 22).

```bash
git clone <your-repo-url> stockman && cd stockman
npm install
cp .env.example .env        # add ANTHROPIC_API_KEY (that's the only required key)

npm run ingest              # download & cache the universe's price history
npm run backtest            # run the simulation (Pomerene cache on)
npm run backtest -- --no-cache   # baseline run, every tick hits the live LLM
```

Quick smoke run over the last N trading days:

```bash
npm run backtest -- --days=30
```

### Do I need a Pomerene or OpenAI key?

**No.** The cache runs in-process (in-memory store) — no Pomerene account required. No OpenAI key either: matching is exact, so nothing is embedded. The only required key is `ANTHROPIC_API_KEY`.

## Configuration

All via `.env` (see `.env.example`). Highlights:

| Variable | Default | Meaning |
|---|---|---|
| `SYMBOLS` | `AAPL,NVDA,TSLA,MSFT,AMZN` | Universe Claude manages |
| `START_DATE` / `END_DATE` | `2021-06-01` / `2026-06-01` | Backtest window |
| `STARTING_CASH` | `100000` | Starting capital (USD) |
| `BASE_TRADE_USD` | `4000` | Base buy size; scaled 1–2× by conviction |
| `MAX_POSITION_PCT` | `0.25` | Hard cap per position (fraction of equity) |
| `CASH_FLOOR_PCT` | `0.05` | Minimum cash reserve |
| `STOP_LOSS_PCT` / `TAKE_PROFIT_PCT` | `0` | Protective exits (0 disables) |
| `BACKTEST_CACHE` | `on` | Cache on/off (overridden by `--no-cache`) |

## Project layout

```
src/
  config.ts            # single source of truth: universe, risk, pricing
  indicators.ts        # pure RSI (Wilder) + SMA
  data/ingest.ts       # Yahoo Finance → data/<symbol>.json
  broker/broker.ts     # libsql multi-position virtual broker
  agent/tradingAgent.ts# Mastra agent + evaluate() (the cacheable unit)
  risk.ts              # sizing + caps + protective exits
  cache/situation.ts   # what counts as "the same situation" (the cache key)
  cache/pomerene.ts    # Pomerene trajectory-cache wrapper
  workflow/backtest.ts # the deterministic tick loop + report
  workflow/shadow-*.ts # shadow log and its replay report
```

## License

[MIT](./LICENSE) © Kyle Ma

Built with [Mastra](https://mastra.ai), [Pomerene](https://www.npmjs.com/package/@pomerene/sdk), and the Claude API.
