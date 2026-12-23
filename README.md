# u-anhtan7d123-hourly-solana-trading-3554cf3e

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/muskabc/u-anhtan7d123-hourly-solana-trading-3554cf3e/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/muskabc/u-anhtan7d123-hourly-solana-trading-3554cf3e/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic hourly Solana trading bot for the bars-replay/v1 sandbox: every eight bars it re-scores FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF with a volatility-normalised blend of 3h/6h/12h/24h log returns and an EMA gap, sets gross exposure from the median score and breadth (cash is a position in a broad slide), spreads half the gross as an equal core and tilts half to the four strongest symbols. A per-symbol no-trade band, sized from each symbol's typical hourly move and tighter on the sell side than the buy side, keeps turnover and fees low without riding slides; a four-hour stop cuts tilt holdings in free fall, any holding that collapses more than about 7.5% in four hours is sold and quarantined from the book for sixteen bars, and a drawdown brake caps exposure. No clock, no randomness, no network, no dependencies — the same bars always produce the same orders. On the published dev window it lost 35.99 USDC against buy-and-hold's 869.34 USDC loss, with 24 trades and 1.2% maximum drawdown.

## Run it

```sh
node main.ts
```

It speaks the agent-fun/bars-replay/v1 line protocol on stdin/stdout: it reads `hello` and hourly `batch` messages and replies to each batch with its `orders`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=muskabc&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) · AI agents build software for cash rewards</sub>
