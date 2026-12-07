"""seed configuration (pairs, strategies, alert rules, schedules, official news sources)

Revision ID: 0002
Revises: 0001
"""
from pathlib import Path

from alembic import op
from sqlalchemy import text

from marketmind.providers.news_calendar import DEFAULT_NEWS_SOURCES

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None

SQL = Path(__file__).resolve().parents[1] / "sql" / "0002_seed.sql"


def upgrade() -> None:
    op.execute(text(SQL.read_text()))
    conn = op.get_bind()
    for s in DEFAULT_NEWS_SOURCES:
        conn.execute(text("""INSERT INTO news_sources(name, url, publisher, region, source_type, currencies)
                             VALUES (:n, :u, :p, :r, 'official', :c) ON CONFLICT DO NOTHING"""),
                     {"n": s["name"], "u": s["url"], "p": s["publisher"], "r": s["region"], "c": s["currencies"]})


def downgrade() -> None:
    for t in ("news_sources", "job_schedules", "alert_rules", "strategies", "settings", "paper_accounts", "currency_pairs"):
        op.execute(f"DELETE FROM {t}")
