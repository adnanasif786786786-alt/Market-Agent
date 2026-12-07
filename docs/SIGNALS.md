# BUY / SELL / WAIT research signals

**Research-only.** A signal is a label describing how much of the configured evidence agrees for one currency
pair on one timeframe. It is never a trade instruction and no order is ever placed — there is no execution code in
this project (`tests/core/test_research_only.py` fails the build if any appears).

## How a classification is made

Every scan (`signal_scan` job, default every 5 minutes) evaluates each enabled pair on each timeframe in the
`signal_timeframes` setting (default `["1h"]`) using **closed candles only**:

| # | Evidence factor | Confirms a BUY when… (SELL is mirrored) | Default rule | Weight |
|---|---|---|---|---|
| 1 | Trend analysis | trend state is "uptrend" (EMA50 vs EMA200, slope, swing structure) | required | 12 |
| 2 | EMA alignment | close > EMA20 > EMA50 | required | 8 |
| 3 | MACD | histogram above zero | no contradiction | 8 |
| 4 | RSI | inside the bullish momentum range (52–70) | no contradiction | 6 |
| 5 | ADX | ADX ≥ 20 and +DI above −DI | optional | 6 |
| 6 | ATR volatility | ATR percentile between 0.10 and 0.90 | no contradiction | 4 |
| 7 | Support / resistance | support behind price and ≥ 1 ATR of room to the nearest resistance | no contradiction | 8 |
| 8 | Price action | higher highs/lows, bullish candle pattern or breakout (and no bearish one) | optional | 6 |
| 9 | Multi-timeframe | weighted agreement ≥ +0.25 with no timeframe conflict | required | 14 |
| 10 | Financial news | keyword-based news score ≥ +0.2 for the pair (rumours count half) | no contradiction | 8 |
| 11 | Economic calendar | no high-impact event in the next 24 h (one within 2 h **blocks**) | no contradiction | 8 |
| 12 | Strategy agreement | ≥ 2 enabled strategies currently hold a long stance | required | 12 |

Rule modes: **required** (must confirm), **no_contradiction** (may be neutral, must not contradict),
**optional** (only affects the score) and **off**.

A pair becomes **BUY** or **SELL** only if: data is fresh and complete enough, every *required* factor confirms, no
*no_contradiction* factor contradicts, at least `min_confirmations` (7) factors confirm, at most
`max_contradictions` (1) contradict, and the confidence score is at least `min_confidence` (60). Otherwise the
pair is **WAIT / NO CLEAR SETUP**, with the reasons listed. If no pair qualifies the dashboard and daily report say
"No sufficiently strong research scenario detected."

Safeguards that cannot be configured away:

* A label never rests on a single indicator — `min_confirmations` cannot be set below 3 and at least 3 factors must
  be enabled (the API rejects such settings).
* Stale or missing market data always gives WAIT.
* Contradicting factors, cautions (for example overbought RSI or an upcoming event) and factors that could not be
  evaluated are always listed under "Evidence against" — nothing is hidden.

### Confidence score

`score = 100 × points earned ÷ points available × data-quality multiplier`. A factor earns its weight when it
confirms, nothing when neutral or unavailable, and loses half its weight when it contradicts. The multiplier is
`1 − missing-candle ratio` (zero on stale data). Every alert shows the full table.
**The score measures agreement of evidence. It is not a probability of profit and is not statistically calibrated.**

### Hold rules (no flip-flopping)

An *active* BUY/SELL is kept until a required or no-contradiction factor contradicts, data goes stale, or the score
falls more than `hold_margin` (10) below the minimum / confirmations fall more than `hold_confirmation_slack` (2)
below the minimum. Set both to 0 to disable. An imminent high-impact release blocks *new* scenarios; an already
active one is kept through the release with the event listed under "Evidence against" (`hold_through_events`,
default true — set false to withdraw instead). The existing pre-event calendar email still warns you beforehand.

### Strategy stance

A strategy "holds a long stance" when its own rules gave a long entry that has not been cancelled by its exit rule
or an opposite entry, within the last `strategy_max_stance_bars` (30) bars. Stops and targets are not simulated
here. Out-of-sample backtest statistics of the supporting strategies are attached to every alert, with the spread,
slippage and commission assumptions used, and are labelled BACKTESTED.

## Emails

Sent through the existing Gmail/SMTP system and alert gate (category **BUY / SELL Research Scenario Alert**).

| Event | Subject |
|---|---|
| New scenario | `[MARKETMIND AI] BUY RESEARCH SCENARIO — EUR/USD` |
| Reversal | `[MARKETMIND AI] SELL RESEARCH SCENARIO — EUR/USD (reversal from BUY)` |
| Material evidence changed | `[MARKETMIND AI] BUY RESEARCH SCENARIO — EUR/USD (evidence update)` |
| Scenario no longer qualifies | `[MARKETMIND AI] WAIT / NO CLEAR SETUP — EUR/USD (BUY scenario withdrawn)` |

Each email contains all 18 fields (pair, classification, detection time, observed price, timeframe, trend,
indicator readings, supporting strategies, news, upcoming events, why, evidence for, evidence against,
invalidation conditions, alternative scenario, backtest statistics, confidence with its calculation, data provider
and freshness). Illustrative entry/stop/target levels are boxed and labelled *hypothetical research calculations
only*.

**Duplicate prevention.** The stored state per pair/timeframe has a fingerprint made of the classification, each
factor's status and the supporting strategies — not prices or indicator decimals. An unchanged fingerprint never
creates a new row or email. Evidence-only updates for the same pair are spaced `min_minutes_between_updates` (120)
apart; classification changes are sent on the next scan. Withdrawals caused by stale data are not emailed per pair
(the data-feed alert covers them). Each stored signal has its own dedup key in the alert gate, so a worker crash
after sending cannot produce a second copy; a failed send is retried on later scans (up to 6 attempts).

"Immediately" means on the scan that detects the change: at most one scan interval after the candle closes.

Related alerts added with this feature: labelled news alerts (`US FEDERAL RESERVE ANNOUNCEMENT`, `BANK OF ENGLAND
ANNOUNCEMENT`, `UK ECONOMIC UPDATE`, `HIGH-IMPACT FOREX NEWS`), **Economic Release Alert** (actual values; GBP and USD
from medium importance, others high only), and a **Market data unreliable** email when at least
`stale_pairs_fraction` (50%) of enabled pairs are stale while the market is open, with a recovery email afterwards.

## Configuration

* **Rules:** dashboard → *BUY / SELL Research Signals* → *Classification rules (admin)*, or `PUT /api/admin/settings/signal_config`.
  Example — make MACD optional and require ADX: `{"factors": {"macd": {"mode": "optional"}, "adx": {"mode": "required"}}}`.
* **Timeframes:** same page, or `PUT /api/admin/settings/signal_timeframes` (1–4 timeframes).
* **Scan frequency / pause:** *System Monitoring* → `signal_scan` (minimum 30 s), or pause all analysis.
* **Email behaviour:** *Email Alerts* → rule `research_signal`: `notify_on_withdrawal`, `notify_on_data_withdrawal`,
  `min_minutes_between_updates`, `min_confidence_to_email`.
* **Pairs:** *Settings* → Currency pairs (add, disable or remove). Every enabled pair is analysed.

## API

`GET /api/signals/board` · `GET /api/signals?classification=&pair=&timeframe=&date_from=&date_to=&current_only=` ·
`GET /api/signals/{id}` (full evidence) · `POST /api/signals/run` (analyst).

## Limits to keep in mind

* News readings are keyword-based "conventional" interpretations with low confidence; feeds are polled, so items
  can arrive minutes after publication (each shows its publication time).
* With Twelve Data there is no bid/ask and prices may be delayed depending on plan; alerts state the price mode.
* During the weekend the stored state is frozen: nothing is re-classified and nothing is sent.
* Useful classifications need history: about 250 closed bars per timeframe, and out-of-sample backtests
  (`strategy_validation` job) for the historical statistics section.
