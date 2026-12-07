"""BUY / SELL / WAIT research signals: table, alert rules, scheduled job, settings

Revision ID: 0003
Revises: 0002
"""
from pathlib import Path

from alembic import op
from sqlalchemy import text

revision = "0003"
down_revision = "0002"
branch_labels = None
depends_on = None

SQL = Path(__file__).resolve().parents[1] / "sql" / "0003_signals.sql"


def upgrade() -> None:
    op.execute(text(SQL.read_text()))


def downgrade() -> None:
    op.execute("DROP TABLE IF EXISTS research_signals")
    op.execute("ALTER TABLE economic_events DROP COLUMN IF EXISTS result_alert_sent")
    op.execute("DELETE FROM alert_rules WHERE category IN ('research_signal', 'economic_release')")
    op.execute("DELETE FROM job_schedules WHERE name = 'signal_scan'")
    op.execute("DELETE FROM settings WHERE key IN ('signal_config', 'signal_timeframes')")
