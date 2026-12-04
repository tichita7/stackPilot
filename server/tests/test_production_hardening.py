import os
import sys
import json
import time
import threading
from io import BytesIO
from unittest.mock import MagicMock, patch
import pytest
import httpx

SERVER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if SERVER_DIR not in sys.path:
    sys.path.insert(0, SERVER_DIR)

import main
from psycopg2 import pool


def make_post(path: str, json_data=None, files=None, data=None, headers=None):
    async def _req():
        kwargs = {}
        if json_data is not None:
            kwargs["json"] = json_data
        if files is not None:
            kwargs["files"] = files
        if data is not None:
            kwargs["data"] = data
        if headers is not None:
            kwargs["headers"] = headers
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=main.app, raise_app_exceptions=False),
            base_url="http://testserver",
        ) as client:
            return await client.post(path, **kwargs)
    return __import__("asyncio").run(_req())


def make_get(path: str, headers=None):
    async def _req():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=main.app, raise_app_exceptions=False),
            base_url="http://testserver",
        ) as client:
            return await client.get(path, headers=headers)
    return __import__("asyncio").run(_req())


@pytest.fixture(autouse=True)
def clean_rate_limit_buckets():
    with main._rate_limit_lock:
        main._rate_limit_buckets.clear()
    yield
    with main._rate_limit_lock:
        main._rate_limit_buckets.clear()


class TestResourceLimitsAndPayloadCaps:
    """Tests for bounded PDF uploads, page/text caps, input caps, and early 413 checks."""

    def test_oversized_content_length_rejected_early_with_413_and_cors(self):
        oversized_json_len = str(main.MAX_JSON_BODY_BYTES + 1)
        res = make_post(
            "/api/debug-assistant",
            headers={
                "Content-Length": oversized_json_len,
                "Origin": "https://stack-pilot-agentic.vercel.app",
            },
            json_data={"id_token": "tok", "error": "x"},
        )
        assert res.status_code == 413
        assert res.json().get("detail") == "Request payload exceeds the maximum allowed size."
        assert res.headers.get("access-control-allow-origin") == "https://stack-pilot-agentic.vercel.app"

        oversized_pdf_len = str(main.MAX_PDF_UPLOAD_BYTES + main.MAX_MULTIPART_OVERHEAD_BYTES + 1)
        res_pdf = make_post(
            "/api/review-resume",
            headers={"Content-Length": oversized_pdf_len},
            files={"file": ("resume.pdf", BytesIO(b"%PDF-1.4"), "application/pdf")},
            data={"id_token": "tok"},
        )
        assert res_pdf.status_code == 413
        assert res_pdf.json().get("detail") == "PDF file exceeds the maximum allowed size."

    @patch("main.log_session")
    @patch("main.client.chat.completions.create")
    @patch("main.verify_firebase_token", return_value="uid_limits")
    def test_debug_code_language_and_goal_limits_enforced_before_llm(self, mock_verify, mock_llm, mock_log):
        res_err = make_post(
            "/api/debug-assistant",
            json_data={"id_token": "tok", "error": "E" * (main.MAX_ERROR_LOG_CHARS + 1)},
        )
        assert res_err.status_code == 413
        assert res_err.json().get("detail") == "Error description exceeds the maximum allowed length."

        res_code = make_post(
            "/api/code-explain",
            json_data={"id_token": "tok", "code": "C" * (main.MAX_CODE_CHARS + 1)},
        )
        assert res_code.status_code == 413
        assert res_code.json().get("detail") == "Source code exceeds the maximum allowed length."

        res_lang = make_post(
            "/api/code-explain",
            json_data={"id_token": "tok", "code": "x = 1", "language": "L" * (main.MAX_LANGUAGE_CHARS + 1)},
        )
        assert res_lang.status_code == 400
        assert res_lang.json().get("detail") == "Invalid language specification."

        res_goal = make_post(
            "/api/repository-copilot",
            json_data={
                "id_token": "tok",
                "repo_url": "https://github.com/owner/repo",
                "goal": "G" * (main.MAX_GOAL_CHARS + 1),
            },
        )
        assert res_goal.status_code == 413
        assert res_goal.json().get("detail") == "Analysis goal exceeds the maximum allowed length."

        res_url = make_post(
            "/api/repository-copilot",
            json_data={
                "id_token": "tok",
                "repo_url": "https://github.com/owner/" + ("r" * main.MAX_REPO_URL_CHARS),
            },
        )
        assert res_url.status_code == 400

        mock_llm.assert_not_called()
        mock_log.assert_not_called()

    @patch("main.log_session")
    @patch("main.PdfReader")
    @patch("main.client.chat.completions.create")
    @patch("main.verify_firebase_token", return_value="uid_pdf_cap")
    def test_pdf_upload_byte_limit_page_limit_and_text_cap(self, mock_verify, mock_llm, mock_reader, mock_log):
        # 1. Exact upload byte cap enforced even inside stream read
        with patch.object(main, "MAX_PDF_UPLOAD_BYTES", 10):
            res_big = make_post(
                "/api/review-resume",
                files={"file": ("big.pdf", BytesIO(b"%PDF-1.4-OVER-TEN-BYTES"), "application/pdf")},
                data={"id_token": "tok"},
            )
            assert res_big.status_code == 413
            assert res_big.json().get("detail") == "PDF file exceeds the maximum allowed size."
            mock_reader.assert_not_called()

        # 2. Excessive page count rejected cleanly with 400
        too_many_pages = [MagicMock() for _ in range(main.MAX_PDF_PAGES + 1)]
        mock_reader.return_value = MagicMock(is_encrypted=False, pages=too_many_pages)
        res_pages = make_post(
            "/api/review-resume",
            files={"file": ("many.pdf", BytesIO(b"%PDF-1.4 valid"), "application/pdf")},
            data={"id_token": "tok"},
        )
        assert res_pages.status_code == 400
        assert res_pages.json().get("detail") == "PDF document exceeds the maximum allowed page limit."
        mock_llm.assert_not_called()

        # 3. Extracted text is truncated cleanly to MAX_PDF_TEXT_CHARS before Groq call
        page1 = MagicMock()
        page1.extract_text.return_value = "A" * (main.MAX_PDF_TEXT_CHARS + 500)
        page2 = MagicMock()
        page2.extract_text.return_value = "SHOULD_NOT_BE_READ"
        mock_reader.return_value = MagicMock(is_encrypted=False, pages=[page1, page2])
        mock_llm.return_value = MagicMock(
            choices=[
                MagicMock(
                    message=MagicMock(
                        content=json.dumps({
                            "score": 88,
                            "strengths": ["Clear structure"],
                            "improvements": ["Quantify impact"],
                            "keywords": ["Python"],
                        })
                    )
                )
            ]
        )

        res_ok = make_post(
            "/api/review-resume",
            files={"file": ("dense.pdf", BytesIO(b"%PDF-1.4 dense"), "application/pdf")},
            data={"id_token": "tok"},
        )
        assert res_ok.status_code == 200
        sent_text = mock_llm.call_args.kwargs["messages"][1]["content"]
        assert len(sent_text) <= main.MAX_PDF_TEXT_CHARS + 32
        assert sent_text.endswith("... [Truncated]")
        assert "SHOULD_NOT_BE_READ" not in sent_text
        assert mock_llm.call_args.kwargs.get("timeout") == main.GROQ_TIMEOUT_SECONDS


class TestConcurrencyRateLimitPoolAndSecurity:
    """Tests for AI semaphore saturation, per-user rate limiting, DB pool exhaustion, CORS, and log safety."""

    @patch("main.log_session")
    @patch("main.client.chat.completions.create")
    @patch("main.verify_firebase_token", return_value="uid_busy")
    def test_concurrent_ai_saturation_returns_503(self, mock_verify, mock_llm, mock_log):
        busy_sem = threading.BoundedSemaphore(1)
        busy_sem.acquire()  # Simulate all slots occupied
        try:
            with patch.object(main, "ai_concurrency_semaphore", busy_sem), \
                 patch.object(main, "AI_CONCURRENCY_ACQUIRE_TIMEOUT", 0.01):
                res = make_post(
                    "/api/debug-assistant",
                    json_data={"id_token": "tok", "error": "NullPointerException"},
                )
            assert res.status_code == 503
            assert res.json().get("detail") == "Service is currently busy handling AI requests. Please try again shortly."
            assert res.headers.get("retry-after") == "5"
            mock_llm.assert_not_called()
        finally:
            busy_sem.release()

    @patch("main.log_session")
    @patch("main.client.chat.completions.create")
    @patch("main.verify_firebase_token", return_value="uid_rl")
    def test_per_user_rate_limit_enforced_with_429_and_isolated_per_uid(self, mock_verify, mock_llm, mock_log):
        mock_llm.return_value = MagicMock(
            choices=[
                MagicMock(
                    message=MagicMock(
                        content=json.dumps({
                            "confidence": 90,
                            "rootCause": "Test",
                            "technicalExplanation": ["Explain"],
                            "fixedCode": "",
                            "prevention": ["Prevent"],
                        })
                    )
                )
            ]
        )

        with patch.object(main, "AI_RATE_LIMIT_REQUESTS", 2):
            assert make_post("/api/debug-assistant", json_data={"id_token": "t", "error": "e1"}).status_code == 200
            assert make_post("/api/debug-assistant", json_data={"id_token": "t", "error": "e2"}).status_code == 200
            third = make_post("/api/debug-assistant", json_data={"id_token": "t", "error": "e3"})
            assert third.status_code == 429
            assert third.json().get("detail") == "Rate limit exceeded. Please wait a moment and try again."
            assert third.headers.get("retry-after") == str(main.AI_RATE_LIMIT_WINDOW_SECONDS)

            # Different UID must remain unaffected
            mock_verify.return_value = "uid_other"
            assert make_post("/api/debug-assistant", json_data={"id_token": "t", "error": "e4"}).status_code == 200

    @patch("main.verify_firebase_token", return_value="uid_pool")
    def test_get_db_pool_missing_or_exhausted_returns_safe_503(self, mock_verify):
        with patch.object(main, "connection_pool", None):
            res_none = make_get("/api/dashboard-analytics/uid_pool", headers={"Authorization": "Bearer tok"})
            assert res_none.status_code == 503
            assert res_none.json().get("detail") == "Database temporarily busy. Please try again shortly."

        exhausted_pool = MagicMock()
        exhausted_pool.getconn.side_effect = pool.PoolError("connection pool exhausted")
        with patch.object(main, "connection_pool", exhausted_pool):
            res_full = make_post("/api/sync-user", json_data={"id_token": "tok"})
            assert res_full.status_code == 503
            assert res_full.json().get("detail") == "Database temporarily busy. Please try again shortly."

    def test_cors_production_origins_restrict_localhost(self, monkeypatch):
        monkeypatch.delenv("CORS_ALLOWED_ORIGINS", raising=False)
        monkeypatch.setenv("ENVIRONMENT", "production")
        assert main.get_allowed_cors_origins() == ["https://stack-pilot-agentic.vercel.app"]

        monkeypatch.setenv("CORS_ALLOWED_ORIGINS", "https://app.example.com/, invalid-origin")
        assert main.get_allowed_cors_origins() == ["https://app.example.com"]

    @patch("main.release_db")
    @patch("main.get_db")
    def test_log_session_sanitizes_newlines_and_sync_bounds_fields(self, mock_get_db, mock_release_db):
        mock_conn = MagicMock()
        mock_cur = MagicMock()
        mock_conn.cursor.return_value = mock_cur
        mock_get_db.return_value = mock_conn

        main.log_session("uid_san", "debug-assistant", "line1\r\nline2\nline3")
        inserted_args = mock_cur.execute.call_args[0][1]
        assert "\n" not in inserted_args[2]
        assert "\r" not in inserted_args[2]
        mock_release_db.assert_called_once_with(mock_conn)
