"""initial schema

Revision ID: 0001
Revises:
"""
from pathlib import Path

from alembic import op
from sqlalchemy import text

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None

SQL = Path(__file__).resolve().parents[1] / "sql" / "0001_initial.sql"

TABLES = ["system_events", "agent_heartbeats", "job_runs", "job_schedules", "reports", "notifications", "alert_rules",
          "paper_equity", "paper_transactions", "paper_positions", "paper_accounts", "backtest_trades", "backtest_runs",
          "scenarios", "research_snapshots", "strategies", "economic_events", "news_items", "news_sources",
          "data_quality_reports", "quotes", "candles", "currency_pairs", "provider_status", "provider_credentials",
          "settings", "audit_logs", "sessions", "users"]


def upgrade() -> None:
    op.execute(text(SQL.read_text()))


def downgrade() -> None:
    for t in TABLES:
        op.execute(f"DROP TABLE IF EXISTS {t} CASCADE")
