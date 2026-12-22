# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this project is

A local, open-source financial backtesting engine in TypeScript where **Claude manages a multi-asset stock portfolio** (BUY / SELL / TRIM / HOLD) across years of real market history, accelerated by the **Pomerene** trajectory cache (`@pomerene/sdk` / `@pomerene/core`). It is a genuinely usable tool *and* a showcase for Pomerene, which is the repo owner's own published product.

Two design pressures coexist: it should be a real portfolio backtester, AND a fair before/after demonstration of the cache. The second pressure is why everything except the single LLM call is deterministic (see Invariant below).

## Commands

```
npm run ingest      # download & cache 5y daily OHLCV to data/<SYMBOL>.json (Yahoo Finance, no API key)
npm run backtest    # run the day-by-day simulation (requires ANTHROPIC_API_KEY)
npm run typecheck   # tsc --noEmit, strict
```

`npm test` (free, offline) checks that different situations never share a decision. There is no linter; `npm run typecheck` is the static gate. To run a single module directly during development, invoke it with `tsx` (e.g. `npx tsx src/data/ingest.ts`).

Copy `.env.example` to `.env` first. **`ANTHROPIC_API_KEY` is the only required key.** There is **no Pomerene API key** — the cache runs in-process (`InMemoryTrajectoryStore`). No `OPENAI_API_KEY` either: matching is exact and nothing is embedded.

CLI flags on the backtest: `--cache` (reuse decisions; off by default because about 10% are wrong), `--no-cache` (force off), `--yes` (allow a run estimated above $5), `--days=N` (only the last N trading days — use for smoke runs), `--shadow` (measure the cache, never serve from it; costs full price), `--repeat-every=N` (in shadow, ask every Nth question twice; default 5). `npm run shadow:report` replays the latest shadow log against the current cache key for free. Pass after `--`, e.g. `npm run backtest -- --no-cache --days=30`.

## Runtime constraint (important)

Mastra requires **Node >= 22.13.0**. The dev machine has run Node 20.11.1, which installs with `EBADENGINE` warnings and may fail at runtime when Mastra hits Node 22 APIs. If the backtest throws unexplained runtime errors, suspect the Node version before the code.

## Architecture

Each simulated day, for each symbol with enough history, the loop runs a fixed pipeline:

```
protective exits (risk.ts, deterministic, no LLM)
   └─ none? ─► evaluate(symbol, price, position)  ── Claude, wrapped by Pomerene
                  └─► risk.ts sizes order (caps + cash floor) ─► broker buy()/sell() ─► SQLite
                                                                          └─ token usage ─► savings report
```

- **`src/config.ts`** — single source of truth for every tunable: `symbols` (the universe), dates, cash, `baseTradeUsd`, indicator periods, risk limits (`maxPositionPct`, `cashFloorPct`, `stopLossPct`, `takeProfitPct`, `trimFraction`), `cacheEnabled`, model id, pricing. A baseline and a cached run **must** share identical params — the only intended variable is whether Pomerene wraps the agent. `estimateCostUsd()` converts tokens → dollars for the report.

- **`src/indicators.ts`** — pure `sma()` and `rsi()` (Wilder's smoothing). No I/O, no LLM.

- **`src/data/ingest.ts`** — multi-symbol. `ingestSymbol`/`ingestAll` pull daily bars and cache to `data/<symbol>.json`; `loadOrIngest` reads cache and fetches only what's missing; `unionDates` builds the sorted set of all trading days. **Gotcha:** a cached `data/<SYM>.json` is reused as-is regardless of its date range — delete the file if you change the window for that symbol. Note: yahoo-finance2's default export's static methods are deprecated/typed `never`; ingest uses an instance (`new YahooFinance()`) and passes `return: 'array'`.

- **`src/broker/broker.ts`** — multi-position virtual broker in local SQLite via `@libsql/client` (chosen over `better-sqlite3` to avoid Windows node-gyp). Tables: `account` (cash + date), `holdings` (one row per symbol, shares + weighted avg cost), append-only `trades`. `buy`/`sell` are purely mechanical (clamp to cash / position); all sizing & risk live in `risk.ts`. Local SQLite keeps broker latency out of the cache benchmark.

- **`src/risk.ts`** — the layer the LLM cannot override. `protectiveExit()` (deterministic stop-loss / take-profit, evaluated *before* the LLM so a triggered exit skips the call entirely). `applyDecision()` turns a `Decision` into an actual order, enforcing `maxPositionPct` and the cash floor; BUY size scales 1×→2× `baseTradeUsd` by the agent's `conviction`.

- **`src/agent/tradingAgent.ts`** — the Mastra `Agent` and `evaluate(input) => Promise<{decision, usage}>`. **Keep `evaluate`'s `(input) => Promise<output>` shape stable — it is the exact unit `wrapAgent` caches.** `DecisionSchema` is `{ action: BUY|SELL|TRIM|HOLD, conviction: 0..1, rationale }` via Mastra structured output. The agent gets per-symbol portfolio context (position weight, unrealized P/L, cash %).

- **`src/cache/situation.ts`** — `cacheKey()` is a **discretized** regime string: `<symbol> rsi:<bucket> trend:<bucket> pos:<bucket> cash:<bucket>`. Anything that should change the decision must change this key. When shadow mode finds a wrong match, split the bucket here and add the pair to `test/wrong-hits.json`.

- **`src/cache/pomerene.ts`** — `createTradingCache(rawEvaluate, { onResult?, onShadow? })` wraps `evaluate` with Pomerene's `wrapAgent`. **Exact matches only: do not re-enable similarity matching.** Real embeddings score 95% of different same-ticker situations as a match. `estimateCost` records the real token cost so `costSavedUsd` is accurate; cache hits return zero usage. Uses an in-process `Pomerene` + `InMemoryTrajectoryStore` + `MetricsCounter`.

- **`src/workflow/backtest.ts`** — the deterministic tick loop + report. Parses `--no-cache`/`--cache`/`--days=N`, builds per-symbol `Series` for O(1) date lookups, iterates `unionDates`, runs the pipeline above, and prints holdings / performance / compute (tokens, cost, cache hit-rate, dollars saved).

## Conventions that matter

- **ESM throughout.** `"type": "module"` + `moduleResolution: Bundler`. Relative imports use **`.js` extensions** even though the source is `.ts` (e.g. `import { config } from '../config.js'`). Match this or module resolution breaks.

- **The agent doesn't pass the price window to its tools.** `tradingAgent.ts` holds a module-level `currentWindow` set via `setCurrentWindow()` immediately before each `evaluate()`; the RSI/SMA tools read it and the LLM only passes the `period`. Token-efficient, and safe *only because the backtest is strictly sequential* — never evaluate concurrently.

- **Invariant — everything except the single LLM call is deterministic.** Indicators, broker math, risk sizing, and data are reproducible so the same decision always produces the same downstream state. A cached decision may still differ from what the model would say that day; `--shadow` measures how often. Preserve it when adding code.
