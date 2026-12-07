-- Gold (XAU/USD) as a research instrument.
--
-- It is quoted like a currency pair — base XAU, quote USD — so it needs no schema change, only the
-- right pip size: ten cents a pip, the broker convention, and a 3-pip (30-cent) spread assumption,
-- which is a realistic retail spread on gold and keeps backtest costs honest.
INSERT INTO currency_pairs (symbol, base, quote, pip_size, spread_pips_assumption) VALUES
 ('XAU/USD','XAU','USD',0.1,3.0)
ON CONFLICT (symbol) DO NOTHING;

-- Gold reacts to US data and to Fed speakers, so the economic-release alert watches USD first.
UPDATE alert_rules
   SET threshold = '{"min_importance": 3, "priority_currencies": ["USD", "XAU", "EUR"], "priority_min_importance": 2, "max_age_hours": 6}'
 WHERE category = 'economic_release';
