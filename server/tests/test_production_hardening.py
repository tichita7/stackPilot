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

    def test_streamed_oversized_body_without_content_length_rejected_before_parsing_with_cors(self):
        async def _send_chunked(path: str, chunks: list[bytes], content_type: str):
            async def _gen():
                for chunk in chunks:
                    yield chunk

            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=main.app, raise_app_exceptions=False),
                base_url="http://testserver",
            ) as client:
                return await client.post(
                    path,
                    content=_gen(),
                    headers={
                        "Content-Type": content_type,
                        "Origin": "https://stack-pilot-agentic.vercel.app",
                    },
                )

        # 1. Chunked JSON request without Content-Length exceeds MAX_JSON_BODY_BYTES before parsing
        json_chunks = [b'{"id_token":"tok","error":"' + (b"x" * 70000) for _ in range(4)] + [b'"}']
        with patch("main.verify_firebase_token") as mock_verify:
            res_json = __import__("asyncio").run(
                _send_chunked("/api/debug-assistant", json_chunks, "application/json")
            )
            mock_verify.assert_not_called()
        assert res_json.status_code == 413
        assert res_json.json().get("detail") == "Request payload exceeds the maximum allowed size."
        assert res_json.headers.get("access-control-allow-origin") == "https://stack-pilot-agentic.vercel.app"

        # 2. Chunked multipart upload without Content-Length stops before PdfReader / multipart completion
        with patch.object(main, "MAX_PDF_UPLOAD_BYTES", 64), \
             patch.object(main, "MAX_MULTIPART_OVERHEAD_BYTES", 64), \
             patch("main.PdfReader") as mock_reader:
            boundary = "----stackpilotboundary"
            part_chunks = [
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"big.pdf\"\r\nContent-Type: application/pdf\r\n\r\n".encode(),
                b"%PDF-1.4-" + (b"A" * 200),
                f"\r\n--{boundary}--\r\n".encode(),
            ]
            res_pdf = __import__("asyncio").run(
                _send_chunked(
                    "/api/review-resume",
                    part_chunks,
                    f"multipart/form-data; boundary={boundary}",
                )
            )
            mock_reader.assert_not_called()
        assert res_pdf.status_code == 413
        assert res_pdf.json().get("detail") == "PDF file exceeds the maximum allowed size."
        assert res_pdf.headers.get("access-control-allow-origin") == "https://stack-pilot-agentic.vercel.app"

    def test_misleading_small_content_length_still_enforces_actual_stream_limit(self):
        async def _send_spoofed_asgi():
            sent = []
            chunks = [
                {"type": "http.request", "body": b'{"id_token":"tok","error":"' + (b"x" * 100), "more_body": True},
                {"type": "http.request", "body": (b"y" * 200) + b'"}', "more_body": False},
            ]

            async def receive():
                return chunks.pop(0) if chunks else {"type": "http.disconnect"}

            async def send(message):
                sent.append(message)

            scope = {
                "type": "http",
                "asgi": {"version": "3.0"},
                "http_version": "1.1",
                "method": "POST",
                "scheme": "http",
                "path": "/api/debug-assistant",
                "raw_path": b"/api/debug-assistant",
                "query_string": b"",
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", b"16"),
                    (b"origin", b"https://stack-pilot-agentic.vercel.app"),
                ],
                "client": ("127.0.0.1", 12345),
                "server": ("testserver", 80),
            }
            await main.app(scope, receive, send)
            return sent

        with patch.object(main, "MAX_JSON_BODY_BYTES", 200), \
             patch("main.verify_firebase_token") as mock_verify:
            messages = __import__("asyncio").run(_send_spoofed_asgi())
            mock_verify.assert_not_called()

        start_msg = next(m for m in messages if m["type"] == "http.response.start")
        body_bytes = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
        headers = {k.lower(): v for k, v in start_msg["headers"]}
        assert start_msg["status"] == 413
        assert headers.get(b"access-control-allow-origin") == b"https://stack-pilot-agentic.vercel.app"
        assert json.loads(body_bytes.decode())["detail"] == "Request payload exceeds the maximum allowed size."

    def test_invalid_content_length_returns_400_with_cors_header(self):
        res = make_post(
            "/api/debug-assistant",
            headers={
                "Content-Length": "-5",
                "Origin": "https://stack-pilot-agentic.vercel.app",
            },
            json_data={"id_token": "tok", "error": "x"},
        )
        assert res.status_code == 400
        assert res.headers.get("access-control-allow-origin") == "https://stack-pilot-agentic.vercel.app"

    def test_groq_client_explicit_timeout_and_disabled_default_retries(self):
        assert main.GROQ_TIMEOUT_SECONDS == 30.0
        assert main.GROQ_MAX_RETRIES == 0
        assert main.client.timeout == main.GROQ_TIMEOUT_SECONDS
        assert main.client.max_retries == main.GROQ_MAX_RETRIES

    def test_cors_invalid_explicit_config_fails_closed(self, monkeypatch):
        monkeypatch.setenv("ENVIRONMENT", "production")
        monkeypatch.setenv("CORS_ALLOWED_ORIGINS", "*, invalid-origin, ftp://example.com")
        assert main.get_allowed_cors_origins() == []

    @patch("main.release_db")
    def test_log_session_handles_pool_exhaustion_without_crashing(self, mock_release_db):
        exhausted_pool = MagicMock()
        exhausted_pool.getconn.side_effect = pool.PoolError("connection pool exhausted")
        with patch.object(main, "connection_pool", exhausted_pool):
            main.log_session("uid_pool_log", "debug-assistant", "summary")
        mock_release_db.assert_not_called()

    def test_get_db_discards_stale_connections_and_cleans_up_liveness_probe(self):
        stale_closed = MagicMock(closed=1)
        stale_dead_query = MagicMock(closed=0)
        stale_dead_cur = MagicMock()
        stale_dead_cur.execute.side_effect = RuntimeError("SSL SYSCALL error: EOF detected")
        stale_dead_query.cursor.return_value = stale_dead_cur

        healthy_conn = MagicMock(closed=0)
        healthy_cur = MagicMock()
        healthy_cur.fetchone.return_value = (1,)
        healthy_conn.cursor.return_value = healthy_cur

        mock_pool = MagicMock()
        mock_pool.getconn.side_effect = [stale_closed, stale_dead_query, healthy_conn]

        with patch.object(main, "connection_pool", mock_pool), \
             patch.object(main, "DB_POOL_LIVENESS_ATTEMPTS", 3):
            returned = main.get_db()

        assert returned is healthy_conn
        mock_pool.putconn.assert_any_call(stale_closed, close=True)
        mock_pool.putconn.assert_any_call(stale_dead_query, close=True)
        healthy_cur.execute.assert_called_once_with("SELECT 1;")
        healthy_cur.close.assert_called_once()
        healthy_conn.rollback.assert_called_once()

    def test_get_db_returns_503_when_all_liveness_attempts_fail(self):
        dead_conn = MagicMock(closed=1)
        mock_pool = MagicMock()
        mock_pool.getconn.return_value = dead_conn

        with patch.object(main, "connection_pool", mock_pool), \
             patch.object(main, "DB_POOL_LIVENESS_ATTEMPTS", 2):
            with pytest.raises(main.HTTPException) as exc_info:
                main.get_db()
        assert exc_info.value.status_code == 503
        assert mock_pool.putconn.call_count == 2

    def test_opt_in_ipv4_and_bounded_connect_timeouts_preserve_tls_hosts(self, monkeypatch):
        # Production default keeps PREFER_IPV4 disabled
        monkeypatch.delenv("PREFER_IPV4", raising=False)
        assert main._env_bool("PREFER_IPV4", False) is False

        with patch.object(main, "PREFER_IPV4", False):
            no_v4_kwargs = main._resolve_db_pool_kwargs("postgresql://user:pass@db.example.com:5432/app")
        assert no_v4_kwargs["connect_timeout"] == main.DB_CONNECT_TIMEOUT_SECONDS
        assert no_v4_kwargs["keepalives"] == 1
        assert "hostaddr" not in no_v4_kwargs

        fake_addr = [(2, 1, 6, "", ("203.0.113.10", 5432))]
        with patch.object(main, "PREFER_IPV4", True), \
             patch("main.socket.getaddrinfo", return_value=fake_addr):
            v4_kwargs = main._resolve_db_pool_kwargs("postgresql://user:pass@db.example.com:5432/app")
        assert v4_kwargs["host"] == "db.example.com"
        assert v4_kwargs["hostaddr"] == "203.0.113.10"

        with patch.object(main, "PREFER_IPV4", True), \
             patch("main.httpx.HTTPTransport") as mock_transport, \
             patch("main.httpx.Client") as mock_http_client, \
             patch("main.Groq") as mock_groq:
            main._build_groq_client()
        mock_transport.assert_called_once_with(local_address="0.0.0.0")
        assert mock_http_client.call_args.kwargs["timeout"].connect == main.GROQ_CONNECT_TIMEOUT_SECONDS
        assert mock_groq.call_args.kwargs["timeout"] == main.GROQ_TIMEOUT_SECONDS

        mock_session = MagicMock()
        mock_auth_client = MagicMock()
        mock_auth_client._token_verifier.request.session = mock_session
        with patch("main.firebase_auth._get_client", return_value=mock_auth_client):
            client_obj = main.firebase_auth._get_client(MagicMock())
            client_obj._token_verifier.request.session.mount("https://", main._IPv4SourceAddressAdapter())
        assert isinstance(mock_session.mount.call_args.args[1], main._IPv4SourceAddressAdapter)


class TestStructuredAIReliability:
    """Tests strict json_schema enforcement, controlled 1-shot AI regeneration, and non-retryable upstream errors."""

    @staticmethod
    def _mock_choice_response(content: str, finish_reason: str = "stop", ctok: int = 120, rtok: int = 20):
        return MagicMock(
            choices=[MagicMock(finish_reason=finish_reason, message=MagicMock(content=content))],
            usage=MagicMock(
                completion_tokens=ctok,
                completion_tokens_details=MagicMock(reasoning_tokens=rtok),
            ),
        )

    @patch("main.log_session")
    @patch("main.client.chat.completions.create")
    @patch("main.verify_firebase_token", return_value="uid_schema")
    def test_code_explain_sends_strict_json_schema_and_recovers_after_one_regeneration(
        self, mock_verify, mock_llm, mock_log
    ):
        truncated_partial = self._mock_choice_response('{"summary":"incomplete', finish_reason="length", ctok=2048, rtok=1900)
        valid_explain = self._mock_choice_response(json.dumps({
            "summary": "Adds two integers cleanly.",
            "breakdown": ["Takes parameters a and b", "Returns a + b"],
            "complexity": {"time": "O(1)", "space": "O(1)"},
            "improvements": ["Add overflow bounds check if needed."],
        }))
        mock_llm.side_effect = [truncated_partial, valid_explain]

        res = make_post(
            "/api/code-explain",
            json_data={"id_token": "tok", "language": "C++", "code": "int sum(int a, int b) { return a + b; }"},
        )

        assert res.status_code == 200
        assert res.json()["summary"] == "Adds two integers cleanly."
        assert mock_llm.call_count == 2
        first_kwargs = mock_llm.call_args_list[0].kwargs
        assert first_kwargs["response_format"]["type"] == "json_schema"
        assert first_kwargs["response_format"]["json_schema"]["strict"] is True
        assert first_kwargs["reasoning_effort"] == main.GROQ_REASONING_EFFORT
        assert first_kwargs["max_completion_tokens"] == main.GROQ_MAX_COMPLETION_TOKENS
        assert first_kwargs["temperature"] == main.GROQ_TEMPERATURE
        mock_log.assert_called_once()
        assert mock_log.call_args.kwargs["success"] is True

    @patch("main.log_session")
    @patch("main.client.chat.completions.create")
    @patch("main.verify_firebase_token", return_value="uid_dbg_retry")
    def test_debug_regenerates_after_json_validate_failed_and_caps_at_one_retry(
        self, mock_verify, mock_llm, mock_log
    ):
        fake_req = httpx.Request("POST", "https://api.groq.com/openai/v1/chat/completions")
        fake_resp = httpx.Response(400, request=fake_req)
        json_val_err = main.groq.BadRequestError(
            "schema failed",
            response=fake_resp,
            body={"error": {"code": "json_validate_failed", "message": "missing fixedCode"}},
        )
        valid_debug = self._mock_choice_response(json.dumps({
            "confidence": 92,
            "rootCause": "u is None",
            "technicalExplanation": ["None cannot be subscripted."],
            "fixedCode": "return u['name'] if u else None",
            "prevention": ["Guard against None inputs."],
        }))
        mock_llm.side_effect = [json_val_err, valid_debug]

        res = make_post(
            "/api/debug-assistant",
            json_data={"id_token": "tok", "language": "Python", "error": "TypeError", "code": "u['name']"},
        )
        assert res.status_code == 200
        assert mock_llm.call_count == 2
        mock_log.assert_called_once()
        assert mock_log.call_args.kwargs["success"] is True

        # Persistent malformed outputs stop after 2 attempts with 502 and 1 failed session log
        mock_llm.reset_mock()
        mock_log.reset_mock()
        missing_fields = self._mock_choice_response(json.dumps({
            "confidence": 80,
            "rootCause": "Missing fields",
            "technicalExplanation": ["Point"],
        }))
        mock_llm.side_effect = [missing_fields, missing_fields]
        res_fail = make_post(
            "/api/debug-assistant",
            json_data={"id_token": "tok", "language": "Python", "error": "TypeError", "code": "u['name']"},
        )
        assert res_fail.status_code == 502
        assert mock_llm.call_count == 2
        mock_log.assert_called_once()
        assert mock_log.call_args.kwargs["success"] is False

    @patch("main.log_session")
    @patch("main.client.chat.completions.create")
    @patch("main.verify_firebase_token", return_value="uid_no_blind_retry")
    def test_upstream_rate_limit_and_non_schema_errors_are_not_retried(
        self, mock_verify, mock_llm, mock_log
    ):
        fake_req = httpx.Request("POST", "https://api.groq.com/openai/v1/chat/completions")
        rate_resp = httpx.Response(429, request=fake_req)
        mock_llm.side_effect = main.groq.RateLimitError("rate limit", response=rate_resp, body=None)

        res_rl = make_post(
            "/api/code-explain",
            json_data={"id_token": "tok", "code": "x = 1"},
        )
        assert res_rl.status_code == 429
        assert res_rl.json()["detail"] == "Rate limit exceeded. Please wait a moment and try again."
        assert mock_llm.call_count == 1
        mock_log.assert_called_once()
        assert mock_log.call_args.kwargs["success"] is False

        mock_llm.reset_mock()
        mock_log.reset_mock()
        bad_req_resp = httpx.Response(400, request=fake_req)
        mock_llm.side_effect = main.groq.BadRequestError(
            "context length exceeded",
            response=bad_req_resp,
            body={"error": {"code": "context_length_exceeded"}},
        )
        res_bad = make_post(
            "/api/code-explain",
            json_data={"id_token": "tok", "code": "x = 1"},
        )
        assert res_bad.status_code == 500
        assert mock_llm.call_count == 1
        mock_log.assert_called_once()
        assert mock_log.call_args.kwargs["success"] is False

    @patch("main.log_session")
    @patch("main.client.chat.completions.create")
    @patch("main.verify_firebase_token", return_value="uid_deadline")
    def test_regeneration_skipped_when_deadline_already_exhausted(
        self, mock_verify, mock_llm, mock_log
    ):
        bad_choice = self._mock_choice_response("not valid json")
        clock = {"now": 100.0}

        def _advance_on_call(*args, **kwargs):
            clock["now"] += main.GROQ_TIMEOUT_SECONDS - 0.1
            return bad_choice

        mock_llm.side_effect = _advance_on_call
        with patch("main.time.monotonic", side_effect=lambda: clock["now"]):
            res = make_post(
                "/api/code-explain",
                json_data={"id_token": "tok", "code": "x = 1"},
            )
        assert res.status_code == 502
        assert mock_llm.call_count == 1
        mock_log.assert_called_once()
        assert mock_log.call_args.kwargs["success"] is False

    @patch("main.log_session")
    @patch("main.PdfReader")
    @patch("main.client.chat.completions.create")
    @patch("main.verify_firebase_token", return_value="uid_resume_relevance")
    def test_resume_relevance_classification_rejects_non_resume_with_400_and_preserves_contract(
        self, mock_verify, mock_llm, mock_reader, mock_log
    ):
        page = MagicMock()
        page.extract_text.return_value = "Standard operating workflow for deployment rollback and container health checks."
        mock_reader.return_value = MagicMock(is_encrypted=False, pages=[page])
        mock_llm.return_value = self._mock_choice_response(json.dumps({
            "is_resume": False,
            "score": 0,
            "strengths": [],
            "improvements": [],
            "keywords": [],
        }))

        res_non_resume = make_post(
            "/api/review-resume",
            files={"file": ("workflow.pdf", b"%PDF-1.4 workflow", "application/pdf")},
            data={"id_token": "tok"},
        )
        assert res_non_resume.status_code == 400
        assert res_non_resume.json()["detail"] == "This document does not appear to be a resume. Please upload a valid resume PDF."
        assert "score" not in res_non_resume.json()
        mock_log.assert_called_once()
        assert mock_log.call_args.kwargs["success"] is False

        # Valid resume preserves exact response shape without leaking is_resume
        mock_log.reset_mock()
        page.extract_text.return_value = "Fresher CS Graduate | B.Tech 2026 | Python, React | Built Capstone Project"
        mock_llm.return_value = self._mock_choice_response(json.dumps({
            "is_resume": True,
            "score": 78,
            "strengths": ["Clear project highlight"],
            "improvements": ["Add measurable outcomes"],
            "keywords": ["Python", "React"],
        }))
        res_valid = make_post(
            "/api/review-resume",
            files={"file": ("fresher.pdf", b"%PDF-1.4 resume", "application/pdf")},
            data={"id_token": "tok"},
        )
        assert res_valid.status_code == 200
        body = res_valid.json()
        assert set(body.keys()) == {"score", "strengths", "improvements", "keywords"}
        assert "is_resume" not in body
        mock_log.assert_called_once()
        assert mock_log.call_args.kwargs["success"] is True

    @patch("main.log_session")
    @patch("main.fetch_repository_context")
    @patch("main.client.chat.completions.create")
    @patch("main.verify_firebase_token", return_value="uid_repo_goal_fb")
    def test_repository_copilot_irrelevant_goal_distinguishes_absence_vs_incomplete_evidence(
        self, mock_verify, mock_llm, mock_ctx, mock_log
    ):
        # 1. Inspected files cover tree cleanly, no DB functionality matched -> inspected absence + alternative goal
        ctx_full = MagicMock(
            is_empty=False,
            tree_truncated=False,
            selected_files={"package.json": '{"name":"react"}', "src/index.js": "export default {};"},
            readme_content="# React",
            directory_tree=["package.json", "src/index.js"],
            all_file_paths={"package.json", "src/index.js"},
            languages={"JavaScript": 100},
            failure_reason=None,
            error_message=None,
            upstream_status=200,
        )
        ctx_full.to_prompt_context.return_value = "<repository_context>react</repository_context>"
        mock_ctx.return_value = ctx_full
        mock_llm.return_value = self._mock_choice_response(json.dumps({
            "overview": "UI library with no database layer.",
            "tech_stack": ["JavaScript"],
            "important_files": ["package.json"],
            "quick_start": ["npm install"],
            "developer_insights": {"architecture": "UI", "routing": "None", "state_management": "Hooks"},
            "change_plan": {"files_to_modify": [], "steps": []},
        }))

        res_abs = make_post(
            "/api/repository-copilot",
            json_data={"id_token": "tok", "repo_url": "https://github.com/facebook/react", "goal": "Map DB Schema"},
        )
        assert res_abs.status_code == 200
        plan_abs = res_abs.json()["change_plan"]
        assert plan_abs["files_to_modify"] == []
        assert len(plan_abs["steps"]) == 2
        assert "inspected repository structure" in plan_abs["steps"][0].lower()
        assert "suggested alternative goal" in plan_abs["steps"][1].lower()

        # 2. Truncated/missing source files -> unavailable/incomplete evidence distinction
        ctx_limited = MagicMock(
            is_empty=False,
            tree_truncated=True,
            selected_files={},
            readme_content="# Repo",
            directory_tree=["README.md"],
            all_file_paths={"README.md"},
            languages={"Python": 100},
            failure_reason=None,
            error_message=None,
            upstream_status=200,
        )
        ctx_limited.to_prompt_context.return_value = "<repository_context>limited</repository_context>"
        mock_ctx.return_value = ctx_limited
        res_lim = make_post(
            "/api/repository-copilot",
            json_data={"id_token": "tok", "repo_url": "https://github.com/org/huge", "goal": "Map DB Schema"},
        )
        assert res_lim.status_code == 200
        plan_lim = res_lim.json()["change_plan"]
        assert plan_lim["files_to_modify"] == []
        assert "incomplete" in plan_lim["steps"][0].lower()
        assert "suggested alternative goal" in plan_lim["steps"][1].lower()

    @patch("main.log_session")
    @patch("main.fetch_repository_context")
    @patch("main.client.chat.completions.create")
    @patch("main.verify_firebase_token", return_value="uid_repo_goal_readonly")
    def test_repository_copilot_readonly_goal_preserves_steps_without_alternative_goal(
        self, mock_verify, mock_llm, mock_ctx, mock_log
    ):
        ctx_full = MagicMock(
            is_empty=False,
            tree_truncated=False,
            selected_files={"client/src/firebase.js": "export const auth = {};", "server/main.py": "app = FastAPI()"},
            readme_content="# StackPilot",
            directory_tree=["README.md", "client/src/firebase.js", "server/main.py"],
            all_file_paths={"README.md", "client/src/firebase.js", "server/main.py"},
            languages={"Python": 1000, "JavaScript": 1000},
            failure_reason=None,
            error_message=None,
            upstream_status=200,
        )
        ctx_full.to_prompt_context.return_value = "<repository_context>stackpilot</repository_context>"
        mock_ctx.return_value = ctx_full
        mock_llm.return_value = self._mock_choice_response(json.dumps({
            "overview": "Full-stack app with Firebase auth.",
            "tech_stack": ["FastAPI", "React", "Firebase"],
            "important_files": ["client/src/firebase.js", "server/main.py"],
            "quick_start": ["npm run dev"],
            "developer_insights": {"architecture": "Split SPA + API", "routing": "React Router", "state_management": "React Hooks"},
            "change_plan": {
                "files_to_modify": [],
                "steps": [
                    "Inspect client/src/firebase.js to see Firebase client auth setup.",
                    "Trace verify_firebase_token in server/main.py for backend ID token validation.",
                ],
            },
        }))

        res = make_post(
            "/api/repository-copilot",
            json_data={"id_token": "tok", "repo_url": "https://github.com/tichita7/stackPilot", "goal": "Find Auth Flow"},
        )
        assert res.status_code == 200
        plan = res.json()["change_plan"]
        assert plan["files_to_modify"] == []
        assert len(plan["steps"]) == 2
        assert all("suggested alternative goal" not in s.lower() for s in plan["steps"])
