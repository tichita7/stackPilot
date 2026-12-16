# StackPilot

**StackPilot** is an authenticated full-stack AI developer workspace designed to streamline five high-frequency engineering workflows — debugging failures, explaining unfamiliar code, ATS-style resume review, source-grounded GitHub repository exploration, and safe shell command generation — with deterministic backend validation, isolated per-user analytics, and production-grade reliability safeguards.

- **Live Web App (Vercel):** https://stack-pilot-agentic.vercel.app
- **Production API (Render):** https://stackpilot-oom6.onrender.com

---

## Problem Solved

Generic chat interfaces produce brittle, unvalidated prose that breaks UI parsers, leaks raw exceptions, invents repository file paths, and leaves no execution telemetry. StackPilot addresses this by routing every request through typed schemas, deterministic input/retrieval bounds, strict backend response validation, and Firebase-scoped PostgreSQL activity tracking.

---

## Core AI Workflows

| Tool | Route | Capability & Validation |
| :--- | :--- | :--- |
| **Debug Assistant** | `/ai/debug-assistant` | Diagnoses error traces and source snippets; returns confidence (`0–100`), root cause, technical explanation steps, optional corrected code string, and prevention tips. |
| **Code Explain** | `/ai/code-explain` | Evaluates syntax/completeness before explaining logic; returns summary, step-by-step breakdown, time/space complexity, and improvement suggestions without fabricated execution claims. |
| **Resume Review** | `/ai/review-resume` | Parses text-based PDFs via `pypdf` (`<= 5 MB`, `<= 25` pages, `<= 30,000` extracted characters), classifies document relevance inside the structured AI call (rejecting non-resumes with HTTP `400`), and returns ATS score (`0–100`), strengths, improvements, and keywords. |
| **Repo Copilot** | `/ai/repository-copilot` | Inspects public GitHub repositories via bounded REST retrieval and generates grounded architecture insights, important files, quick-start commands, and multi-step change/investigation plans. |
| **Shell Assistant** | `/ai/neoshell` | Generates copy-only Linux, macOS, and Windows PowerShell commands with clear explanations, deterministic safety checks ([shell_safety.py](server/shell_safety.py)), structured critical-risk refusals, and high-risk copy confirmation gates (never executes commands). |

---

## Architecture & Tech Stack

```text
React 19 SPA (Vite 8, Tailwind CSS 4, React Router 7)
  ├── Firebase Auth SDK (Email/Password, Google, GitHub OAuth)
  └── Authenticated Fetch + AbortController / Session Generation Guards
        │
        ▼
FastAPI Backend (Python 3.11.18, Uvicorn)
  ├── RequestBodyLimitMiddleware (ASGI streamed size caps + CORS)
  ├── Firebase Admin SDK ID Token & UID Verification
  ├── Concurrency Semaphore (8) & Sliding-Window Per-UID Rate Limiter (30/60s)
  ├── Bounded GitHub REST Client (github_service.py)
  ├── Structured Groq Inference (OpenAI GPT-OSS 20B via Groq, strict json_schema)
  └── ThreadedConnectionPool (PostgreSQL / Neon) -> users & sessions telemetry
```

- **Frontend:** React `19.2.6`, Vite `8.4.1`, Tailwind CSS `4.3.0`, React Router `7.18.7`, Firebase SDK `12.19.0`, `react-markdown`, `lucide-react`.
- **Backend:** Python `3.11.18`, FastAPI `0.165.1`, Groq Python SDK `1.7.0` (`openai/gpt-oss-20b`), `firebase_admin` `7.8.0`, `psycopg2-binary` `2.9.13`, `pypdf` `7.2.0`, `requests` `2.34.2`.
- **Deployment:** Vercel (frontend static SPA via [client/vercel.json](client/vercel.json)) and Render (FastAPI web service + PostgreSQL on Neon).

---

## Key Engineering Highlights

### 1. GitHub Source-Grounded Repository Analysis ([github_service.py](server/github_service.py))
Instead of relying on RAG, vector databases, or autonomous multi-agent loops, Repo Copilot performs **deterministic, bounded GitHub REST retrieval**:
- **SSRF & Redirect Safety:** Strict `https://github.com/owner/repo` input validation; `GitHubApiClient.safe_get` disables implicit redirects (`allow_redirects=False`) and explicitly validates up to `2` same-host `https://api.github.com:443` redirect hops (handling moved repositories such as `facebook/react` → `react/react`) while rejecting unsafe schemes, non-443 ports, userinfo, and redirect loops.
- **Strict Resource Budgets:** Maximum `7` GitHub API requests per analysis, `20.0s` total retrieval deadline, `8s` read / `5s` connect timeouts, `<= 10,000` tree entries, `<= 50 KB` per file, balanced multi-directory tree preview (`30` paths), deterministic manifest + goal-keyword/synonym + entrypoint selection (up to `3` files), and a `20,000`-character prompt ceiling.
- **Data Hygiene & Grounding:** Excludes dependency trees, binaries, lockfiles, and `.env` / key files; redacts recognizable API keys/tokens in memory; strips hallucinated file paths absent from retrieved context; and appends deterministic disclosures whenever trees are truncated or source code is unavailable.

### 2. Structured AI Responses & Bounded Regeneration ([main.py](server/main.py))
- All five endpoints call **OpenAI GPT-OSS 20B via Groq** (`openai/gpt-oss-20b`) with `response_format={"type": "json_schema", "strict": True}`, `temperature=0.1`, `reasoning_effort="low"`, and `max_completion_tokens=2048` (configurable).
- A shared `_invoke_structured_ai` orchestrator validates JSON syntax, numeric finiteness (`NaN`/`Inf` rejection), and strict schema field types, permitting **at most one controlled regeneration retry** within the remaining `GROQ_TIMEOUT_SECONDS` (`30.0s`) deadline on `json_validate_failed`, empty content, truncated JSON, or schema mismatches.
- Non-schema failures (`RateLimitError` → HTTP `429`, timeouts/upstream faults → HTTP `500`, auth/input errors → `401`/`400`/`413`) are never blindly retried, and raw provider exceptions are never returned to clients.

### 3. Firebase Authentication & Frontend Session Isolation
- Protected backend routes verify Firebase ID tokens via `firebase_admin.auth.verify_id_token`; `/api/dashboard-analytics/{uid}` additionally enforces `token_uid == uid` (`403 Forbidden` on mismatch).
- React pages ([Dashboard.jsx](client/src/pages/Dashboard.jsx), [DebugAssistant.jsx](client/src/pages/DebugAssistant.jsx), [CodeExplain.jsx](client/src/pages/CodeExplain.jsx), [ReviewResume.jsx](client/src/pages/ReviewResume.jsx), [RepositoryCopilot.jsx](client/src/pages/RepositoryCopilot.jsx), [NeoShell.jsx](client/src/pages/NeoShell.jsx)) isolate concurrent or stale responses via `AbortController`, synchronous `useRef` submission locks, live `auth.currentUser` UID checks, and auth-session generation counters.

### 4. PostgreSQL Pooling & Dynamic Dashboard Analytics
- Uses `psycopg2.pool.ThreadedConnectionPool` (`minconn=2`, `maxconn=10`) with TCP keepalives, configurable `connect_timeout`, and pre-query `SELECT 1;` liveness checks (cleaning up read-check transactions and discarding stale idle connections up to `3` attempts before raising HTTP `503`).
- Queries a 7-day rolling IST (`Asia/Kolkata`) telemetry window, active-day streak, cycle-over-cycle momentum, favorite assistant, recent runs, average execution latency (`duration_ms`), and optimization yield (`success`).
- Backward-compatible schema detection (`HAS_METRICS_COLUMNS`) paired with an explicit, idempotent migration script ([server/migrate_metrics_columns.py](server/migrate_metrics_columns.py)).

### 5. Rate Limiting, Concurrency & Stream Body Guards
- **ASGI Stream Limits:** `RequestBodyLimitMiddleware` inspects both `Content-Length` and actual streamed ASGI `http.request` bytes before FastAPI multipart/JSON parsing (`413` on oversized uploads/JSON, `400` on invalid headers) while keeping `CORSMiddleware` headers intact.
- **Traffic Shaping:** Per-UID sliding-window rate limiter (`30` requests / `60s` → `429` with `Retry-After`) and `threading.BoundedSemaphore(8)` concurrency cap (`0.25s` acquire timeout → `503`).

---

## Automated Testing & CI ([ci.yml](.github/workflows/ci.yml))

Every push and pull request targeting `main` runs independent GitHub Actions jobs on Ubuntu `24.04` using pinned dependency locks:
- **Frontend (`client/`, Node `24.15.0`):** `npm ci`, `eslint .`, `vitest run --coverage` (`V8`), and `vite build`.
- **Backend (`server/`, Python `3.11.18`):** `pip install -r server/requirements.txt -r server/requirements-test.txt`, `pip check`, `pip_audit -r server/requirements.txt --no-deps --disable-pip`, and `pytest server/tests --cov=server --cov-branch`.
- **Verified Suite Baseline:** `919+` passing automated tests across Vitest (with jsdom lifecycle, auth isolation, and UI contract suites) and pytest (with analytics, GitHub SSRF/redirect, migration, and hardening suites).

---

## Local Setup

### Prerequisites
- Node.js `24.x` (CI pinned: `24.15.0`)
- Python `3.11+` (CI/Render pinned: `3.11.18`)
- PostgreSQL database (e.g., Neon), Firebase project (Auth + Admin SDK JSON), and Groq API key

### 1. Backend (`server/`)
```bash
cd server
python -m venv venv
# Activate venv, then install pinned dependencies
pip install -r requirements.txt
# Configure server/.env (do not commit), then run optional migration if starting fresh/upgrading:
python migrate_metrics_columns.py
uvicorn main:app --host 127.0.0.1 --port 8000
```

### 2. Frontend (`client/`)
```bash
cd client
npm ci
# Configure client/.env and optional client/.env.local (VITE_API_BASE_URL=http://127.0.0.1:8000)
npm run dev
```

### Environment Variables (Names Only)

| Scope | Required Variables | Optional / Recommended Variables |
| :--- | :--- | :--- |
| **Backend (`server/.env`)** | `DATABASE_URL`, `GROQ_API_KEY`, `FIREBASE_SERVICE_ACCOUNT_KEY` | `ENVIRONMENT`, `CORS_ALLOWED_ORIGINS`, `GITHUB_TOKEN`, `DB_CONNECT_TIMEOUT_SECONDS`, `PREFER_IPV4` *(local Windows IPv4 workaround only; keep `false`/unset in production)* |
| **Frontend (`client/.env`)** | `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_APP_ID` | `VITE_API_BASE_URL` *(set to local backend URL in `client/.env.local` or production Render URL in Vercel)* |

For complete production rollout, backup/migration order, environment tuning defaults, and rollback steps, see [DEPLOYMENT.md](DEPLOYMENT.md).

---

## Known Limitations
- **Per-Worker Rate Limit & Concurrency State:** `BoundedSemaphore` (`8`) and the per-UID sliding rate limiter (`30/60s`) operate in-memory per Python worker process rather than across distributed instances.
- **GitHub API Coverage & Quotas:** Repo Copilot samples up to `3` files and `30` directory preview entries per request (`60 req/hr` unauthenticated vs `5,000 req/hr` with optional `GITHUB_TOKEN`); large monorepos may trigger deterministic truncation disclosures.
- **Shell Assistant Heuristic Safety & Compatibility Limits:** Deterministic safety checks in [shell_safety.py](server/shell_safety.py) use static regex and structural pattern matching across primary and alternative commands, cannot guarantee detection of obfuscated payloads, aliases, or subtle semantic edge cases, and cannot inspect live OS/shell versions (such as GNU vs. BSD utility flags or PowerShell `5.1` vs. `7+`). Shell Assistant never executes commands, enforces structured refusals on critical patterns, gates copy on explicit confirmation for high-risk commands, and logs only OS/shell/risk metadata without raw prompts, commands, or context.
- **Groq Tier Token Ceiling:** Under Groq free-tier token-per-minute limits (`8,000` TPM on `openai/gpt-oss-20b`), very dense resumes or rapid bursts can hit upstream `429` rate limits cleanly surfaced to the user.
- **Synchronous Upstream Worker Execution:** Aborting a `fetch` cancels frontend waiting immediately, while synchronous Python worker calls complete or time out up to server bounds (`30s` Groq, `20s` GitHub).
