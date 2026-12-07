-- Seed configuration (idempotent). Contains NO market data — only pairs, sources, rules and schedules.

INSERT INTO currency_pairs (symbol, base, quote, pip_size, spread_pips_assumption) VALUES
 ('EUR/USD','EUR','USD',0.0001,0.8), ('GBP/USD','GBP','USD',0.0001,1.0), ('USD/JPY','USD','JPY',0.01,1.0),
 ('USD/CHF','USD','CHF',0.0001,1.3), ('USD/CAD','USD','CAD',0.0001,1.4), ('AUD/USD','AUD','USD',0.0001,1.0),
 ('NZD/USD','NZD','USD',0.0001,1.5), ('EUR/GBP','EUR','GBP',0.0001,1.2), ('EUR/JPY','EUR','JPY',0.01,1.5),
 ('GBP/JPY','GBP','JPY',0.01,2.5), ('GBP/CHF','GBP','CHF',0.0001,3.0), ('AUD/JPY','AUD','JPY',0.01,1.8),
 ('EUR/AUD','EUR','AUD',0.0001,2.2), ('GBP/AUD','GBP','AUD',0.0001,3.0)
ON CONFLICT (symbol) DO NOTHING;

INSERT INTO strategies (slug, timeframes) VALUES
 ('ma_crossover','{1h,4h,1d}'), ('ema_trend','{1h,4h,1d}'), ('rsi_reversal','{15m,1h,4h}'), ('macd_momentum','{1h,4h,1d}'),
 ('bollinger_reversion','{15m,1h,4h}'), ('breakout','{1h,4h,1d}'), ('support_resistance','{1h,4h,1d}'),
 ('trend_pullback','{1h,4h,1d}'), ('price_action','{1h,4h,1d}'), ('london_session','{15m}'), ('new_york_session','{15m}'),
 ('multi_timeframe','{1h,4h}'), ('atr_volatility','{1h,4h,1d}'), ('momentum','{1h,4h,1d}'), ('supertrend','{1h,4h,1d}')
ON CONFLICT (slug) DO NOTHING;

INSERT INTO alert_rules (category, cooldown_minutes, threshold) VALUES
 ('breaking_news', 0, '{"min_relevance": 0.75, "official_only": true}'),
 ('high_impact_event', 0, '{"lead_minutes": 60, "min_importance": 3}'),
 ('volatility', 120, '{"range_atr_multiple": 2.5, "timeframe": "15m"}'),
 ('research_opportunity', 240, '{"min_score": 0.55}'),
 ('daily_report', 600, '{"hour_utc": 21}'),
 ('weekly_report', 3000, '{"weekday": 4, "hour_utc": 21}'),
 ('data_feed_failure', 60, '{"consecutive_failures": 3}'),
 ('server_failure', 30, '{"heartbeat_timeout_minutes": 10}'),
 ('system_recovery', 0, '{}')
ON CONFLICT (category) DO NOTHING;

INSERT INTO job_schedules (name, task, description, interval_seconds, is_analysis) VALUES
 ('market_quotes',     'marketmind.jobs.market_quotes',     'Latest prices for enabled pairs',                    60,    TRUE),
 ('market_candles',    'marketmind.jobs.market_candles',    'Incremental candle sync + validation',               300,   TRUE),
 ('history_backfill',  'marketmind.jobs.history_backfill',  'Backfill up to HISTORY_DAYS of history',             21600, TRUE),
 ('news',              'marketmind.jobs.news',              'Fetch, dedupe and analyse news sources',             300,   TRUE),
 ('calendar',          'marketmind.jobs.calendar',          'Sync economic calendar; pre-event alerts',           900,   TRUE),
 ('research_scan',     'marketmind.jobs.research_scan',     'Indicators, strategies, MTF, ranking, scenarios',    900,   TRUE),
 ('volatility_watch',  'marketmind.jobs.volatility_watch',  'Volatility spike detection',                         300,   TRUE),
 ('strategy_validation','marketmind.jobs.strategy_validation','Walk-forward refresh of strategy statistics',       86400, TRUE),
 ('paper_portfolio',   'marketmind.jobs.paper_portfolio',   'Mark virtual portfolio to market; virtual stops',    300,   TRUE),
 ('reports',           'marketmind.jobs.reports',           'Daily / weekly reports when due',                    900,   TRUE),
 ('system_health',     'marketmind.jobs.system_health',     'Heartbeats, provider status, failure/recovery',      120,   FALSE),
 ('housekeeping',      'marketmind.jobs.housekeeping',      'Expire sessions, prune old logs',                    3600,  FALSE)
ON CONFLICT (name) DO NOTHING;

INSERT INTO paper_accounts (name, base_currency, starting_balance) VALUES ('Default virtual account', 'USD', 100000)
ON CONFLICT (name) DO NOTHING;

INSERT INTO settings (key, value) VALUES
 ('analysis_paused', 'false'),
 ('primary_timeframe', '"1h"'),
 ('analysis_timeframes', '["1d","4h","1h","15m"]'),
 ('indicators', '{}'),
 ('ranking_weights', '{}'),
 ('research_criteria', '{}'),
 ('backtest_costs', '{"slippage_pips": 0.2, "commission_pips": 0.0}'),
 ('display_timezone', '"UTC"')
ON CONFLICT (key) DO NOTHING;
