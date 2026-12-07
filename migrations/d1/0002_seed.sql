-- Seed configuration (idempotent). Contains NO market data — only pairs, sources, rules and schedules.

INSERT INTO currency_pairs (symbol, base, quote, pip_size, spread_pips_assumption) VALUES
 ('EUR/USD','EUR','USD',0.0001,0.8), ('GBP/USD','GBP','USD',0.0001,1.0), ('USD/JPY','USD','JPY',0.01,1.0),
 ('USD/CHF','USD','CHF',0.0001,1.3), ('USD/CAD','USD','CAD',0.0001,1.4), ('AUD/USD','AUD','USD',0.0001,1.0),
 ('NZD/USD','NZD','USD',0.0001,1.5), ('EUR/GBP','EUR','GBP',0.0001,1.2), ('EUR/JPY','EUR','JPY',0.01,1.5),
 ('GBP/JPY','GBP','JPY',0.01,2.5), ('GBP/CHF','GBP','CHF',0.0001,3.0), ('AUD/JPY','AUD','JPY',0.01,1.8),
 ('EUR/AUD','EUR','AUD',0.0001,2.2), ('GBP/AUD','GBP','AUD',0.0001,3.0)
ON CONFLICT (symbol) DO NOTHING;

INSERT INTO strategies (slug, timeframes) VALUES
 ('ma_crossover','["1h","4h","1d"]'), ('ema_trend','["1h","4h","1d"]'), ('rsi_reversal','["15m","1h","4h"]'),
 ('macd_momentum','["1h","4h","1d"]'), ('bollinger_reversion','["15m","1h","4h"]'), ('breakout','["1h","4h","1d"]'),
 ('support_resistance','["1h","4h","1d"]'), ('trend_pullback','["1h","4h","1d"]'), ('price_action','["1h","4h","1d"]'),
 ('london_session','["15m"]'), ('new_york_session','["15m"]'), ('multi_timeframe','["1h","4h"]'),
 ('atr_volatility','["1h","4h","1d"]'), ('momentum','["1h","4h","1d"]'), ('supertrend','["1h","4h","1d"]')
ON CONFLICT (slug) DO NOTHING;

INSERT INTO alert_rules (category, cooldown_minutes, threshold) VALUES
 ('breaking_news', 0, '{"min_relevance": 0.75, "official_only": true}'),
 ('high_impact_event', 0, '{"lead_minutes": 60, "min_importance": 3}'),
 ('volatility', 120, '{"range_atr_multiple": 2.5, "timeframe": "15m"}'),
 ('research_opportunity', 240, '{"min_score": 0.55}'),
 ('daily_report', 600, '{"hour_utc": 21}'),
 ('weekly_report', 3000, '{"weekday": 4, "hour_utc": 21}'),
 ('data_feed_failure', 60, '{"consecutive_failures": 3, "stale_pairs_fraction": 0.5}'),
 ('server_failure', 30, '{"heartbeat_timeout_minutes": 10}'),
 ('system_recovery', 0, '{}'),
 ('research_signal', 0, '{"notify_on_withdrawal": true, "notify_on_data_withdrawal": false, "min_minutes_between_updates": 120, "min_confidence_to_email": 0}'),
 ('economic_release', 0, '{"min_importance": 3, "priority_currencies": ["GBP", "USD"], "priority_min_importance": 2, "max_age_hours": 6}')
ON CONFLICT (category) DO NOTHING;

INSERT INTO job_schedules (name, task, description, interval_seconds, is_analysis) VALUES
 ('market_quotes',       'jobs.market_quotes',       'Latest prices for enabled pairs',                           60,    1),
 ('market_candles',      'jobs.market_candles',      'Incremental candle sync + validation',                      300,   1),
 ('history_backfill',    'jobs.history_backfill',    'Backfill up to HISTORY_DAYS of history',                    21600, 1),
 ('news',                'jobs.news',                'Fetch, dedupe and analyse news sources',                    300,   1),
 ('calendar',            'jobs.calendar',            'Sync economic calendar; pre-event and release alerts',      900,   1),
 ('research_scan',       'jobs.research_scan',       'Indicators, strategies, MTF, ranking, scenarios',           900,   1),
 ('signal_scan',         'jobs.signal_scan',         'BUY / SELL / WAIT research classification and email alerts', 300,  1),
 ('volatility_watch',    'jobs.volatility_watch',    'Volatility spike detection',                                300,   1),
 ('strategy_validation', 'jobs.strategy_validation', 'Walk-forward refresh of strategy statistics',               86400, 1),
 ('paper_portfolio',     'jobs.paper_portfolio',     'Mark virtual portfolio to market; virtual stops',           300,   1),
 ('reports',             'jobs.reports',             'Daily / weekly reports when due',                           900,   1),
 ('system_health',       'jobs.system_health',       'Heartbeats, provider status, failure/recovery',             120,   0),
 ('housekeeping',        'jobs.housekeeping',        'Expire sessions, prune old logs',                           3600,  0)
ON CONFLICT (name) DO NOTHING;

INSERT INTO paper_accounts (name, base_currency, starting_balance)
VALUES ('Default virtual account', 'USD', 100000)
ON CONFLICT (name) DO NOTHING;

INSERT INTO settings (key, value) VALUES
 ('analysis_paused', 'false'),
 ('primary_timeframe', '"1h"'),
 ('analysis_timeframes', '["1d","4h","1h","15m"]'),
 ('stored_timeframes', '["1w","1d","4h","1h","15m"]'),
 ('indicators', '{}'),
 ('ranking_weights', '{}'),
 ('research_criteria', '{}'),
 ('signal_config', '{}'),
 ('signal_timeframes', '["1h"]'),
 ('backtest_costs', '{"slippage_pips": 0.2, "commission_pips": 0.0}'),
 ('display_timezone', '"UTC"')
ON CONFLICT (key) DO NOTHING;

-- Default official news sources. Feed availability changes over time; each source's last fetch
-- status is shown on the Data Providers page, and admins can add, edit or disable sources.
INSERT INTO news_sources (name, url, publisher, region, source_type, currencies) VALUES
 ('Federal Reserve — press releases', 'https://www.federalreserve.gov/feeds/press_all.xml', 'Federal Reserve', 'US', 'official', '["USD"]'),
 ('US BLS — latest releases', 'https://www.bls.gov/feed/bls_latest.rss', 'US Bureau of Labor Statistics', 'US', 'official', '["USD"]'),
 ('ECB — press releases, speeches', 'https://www.ecb.europa.eu/rss/press.html', 'European Central Bank', 'EU', 'official', '["EUR"]'),
 ('Bank of England — news', 'https://www.bankofengland.co.uk/rss/news', 'Bank of England', 'UK', 'official', '["GBP"]'),
 ('UK ONS — release calendar', 'https://www.ons.gov.uk/releasecalendar?rss', 'Office for National Statistics', 'UK', 'official', '["GBP"]'),
 ('Bank of Japan — what''s new', 'https://www.boj.or.jp/en/rss/whatsnew.xml', 'Bank of Japan', 'JP', 'official', '["JPY"]'),
 ('Reserve Bank of Australia — media releases', 'https://www.rba.gov.au/rss/rss-cb-media-releases.xml', 'Reserve Bank of Australia', 'AU', 'official', '["AUD"]'),
 ('Bank of Canada — press releases', 'https://www.bankofcanada.ca/content_type/press-releases/feed/', 'Bank of Canada', 'CA', 'official', '["CAD"]'),
 ('Reserve Bank of New Zealand — news', 'https://www.rbnz.govt.nz/feeds/news', 'Reserve Bank of New Zealand', 'NZ', 'official', '["NZD"]'),
 ('Swiss National Bank — press releases', 'https://www.snb.ch/public/en/rss/pressrel', 'Swiss National Bank', 'CH', 'official', '["CHF"]'),
 ('IMF — news', 'https://www.imf.org/en/News/rss?language=eng', 'International Monetary Fund', 'INTL', 'official', '[]'),
 ('World Bank — news', 'https://www.worldbank.org/en/news/all?format=rss', 'World Bank', 'INTL', 'official', '[]')
ON CONFLICT (url) DO NOTHING;
