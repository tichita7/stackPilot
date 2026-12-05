import os
import sys
import json
from unittest.mock import MagicMock, patch
import pytest
import httpx

SERVER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if SERVER_DIR not in sys.path:
    sys.path.insert(0, SERVER_DIR)

import main
import migrate_metrics_columns


class TestMetricsColumnsMigration:
    """Tests idempotency, transaction rollback, error sanitization, and compatibility of migrate_metrics_columns.py."""

    def test_missing_database_url_exits_cleanly(self, monkeypatch, capsys):
        monkeypatch.delenv("DATABASE_URL", raising=False)
        with pytest.raises(SystemExit) as exc_info:
            migrate_metrics_columns.run_migration()
        assert exc_info.value.code == 1
        assert "DATABASE_URL environment variable is not set." in capsys.readouterr().err

    @patch("migrate_metrics_columns.psycopg2.connect")
    def test_migration_executes_idempotently_and_verifies_columns(self, mock_connect, monkeypatch, capsys):
        monkeypatch.setenv("DATABASE_URL", "postgresql://user:secret@host/db")
        mock_conn = MagicMock()
        mock_cur = MagicMock()
        mock_cur.fetchall.return_value = [
            ("duration_ms", "integer", "YES"),
            ("success", "boolean", "YES"),
        ]
        mock_conn.cursor.return_value = mock_cur
        mock_connect.return_value = mock_conn

        migrate_metrics_columns.run_migration()
        migrate_metrics_columns.run_migration()

        assert mock_cur.execute.call_count == 4
        ddl_sql = mock_cur.execute.call_args_list[0][0][0]
        assert "ADD COLUMN IF NOT EXISTS duration_ms INT DEFAULT NULL" in ddl_sql
        assert "ADD COLUMN IF NOT EXISTS success BOOLEAN DEFAULT NULL" in ddl_sql
        assert mock_conn.commit.call_count == 2
        assert mock_conn.close.call_count == 2
        assert "Migration completed successfully." in capsys.readouterr().out

    @patch("migrate_metrics_columns.psycopg2.connect")
    def test_partial_failure_rolls_back_without_leaking_connection_details(self, mock_connect, monkeypatch, capsys):
        monkeypatch.setenv("DATABASE_URL", "postgresql://user:supersecret@host/db")
        mock_conn = MagicMock()
        mock_cur = MagicMock()
        mock_cur.execute.side_effect = RuntimeError("FATAL: password failed for postgresql://user:supersecret@host/db")
        mock_conn.cursor.return_value = mock_cur
        mock_connect.return_value = mock_conn

        with pytest.raises(SystemExit) as exc_info:
            migrate_metrics_columns.run_migration()

        assert exc_info.value.code == 1
        mock_conn.rollback.assert_called_once()
        mock_cur.close.assert_called_once()
        mock_conn.close.assert_called_once()
        err_out = capsys.readouterr().err
        assert "supersecret" not in err_out
        assert "RuntimeError" in err_out

    @patch("migrate_metrics_columns.psycopg2.connect")
    def test_incomplete_verification_exits_with_code_1(self, mock_connect, monkeypatch, capsys):
        monkeypatch.setenv("DATABASE_URL", "postgresql://user:secret@host/db")
        mock_conn = MagicMock()
        mock_cur = MagicMock()
        mock_cur.fetchall.return_value = [("duration_ms", "integer", "YES")]
        mock_conn.cursor.return_value = mock_cur
        mock_connect.return_value = mock_conn

        with pytest.raises(SystemExit) as exc_info:
            migrate_metrics_columns.run_migration()

        assert exc_info.value.code == 1
        mock_cur.close.assert_called_once()
        mock_conn.close.assert_called_once()
        assert "Verification incomplete" in capsys.readouterr().err

    @patch("main.release_db")
    @patch("main.get_db")
    def test_log_session_works_in_both_pre_and_post_migration_modes(self, mock_get_db, mock_release_db):
        mock_conn = MagicMock()
        mock_cur = MagicMock()
        mock_conn.cursor.return_value = mock_cur
        mock_get_db.return_value = mock_conn

        with patch.object(main, "HAS_METRICS_COLUMNS", False):
            main.log_session("uid_pre", "debug-assistant", "sum", tokens=100, duration_ms=250, success=True)
            pre_sql = mock_cur.execute.call_args[0][0]
            assert "duration_ms" not in pre_sql

        with patch.object(main, "HAS_METRICS_COLUMNS", True):
            main.log_session("uid_post", "debug-assistant", "sum", tokens=100, duration_ms=250, success=True)
            post_sql = mock_cur.execute.call_args[0][0]
            assert "duration_ms" in post_sql
            assert "success" in post_sql

    @patch("main.release_db")
    @patch("main.get_db")
    @patch("main.verify_firebase_token", return_value="uid_compat")
    def test_dashboard_analytics_pre_migration_mode_succeeds_cleanly(self, mock_verify, mock_get_db, mock_release_db):
        mock_conn = MagicMock()
        mock_cur = MagicMock()
        mock_cur.fetchone.return_value = {
            "recent_sessions": [],
            "weekly_metrics": [],
            "favorite_tool": None,
            "prev_cycle_count": 0,
            "active_days": [],
        }
        mock_conn.cursor.return_value = mock_cur
        mock_get_db.return_value = mock_conn

        async def _get():
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=main.app, raise_app_exceptions=False),
                base_url="http://testserver",
            ) as client:
                return await client.get(
                    "/api/dashboard-analytics/uid_compat",
                    headers={"Authorization": "Bearer valid_tok"},
                )

        with patch.object(main, "HAS_METRICS_COLUMNS", False):
            res = __import__("asyncio").run(_get())

        assert res.status_code == 200
        body = res.json()
        assert body["metrics"]["avg_latency"] == "—"
        assert body["metrics"]["optimization_yield"] == "—"
