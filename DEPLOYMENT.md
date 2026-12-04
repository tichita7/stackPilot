# StackPilot Production Deployment Readiness Runbook

This runbook documents the verified architecture, runtime configuration, environment variables, database migration procedure, deployment sequence, rollback steps, post-deploy verification, and known accepted risks for StackPilot.

> **Security Rule:** This file lists environment variable **names only**. Never commit secret values, API keys, service account JSON blobs, or database connection strings to source control.

---

## 1. Platform & Runtime Targets

| Component | Host | Root Directory | Pinned CI / Target Runtime | Entry / Config |
| :--- | :--- | :--- | :--- | :--- |
| Frontend SPA | Vercel | `client` | Node.js `24.15.0` | [client/package.json](client/package.json), [client/vercel.json](client/vercel.json) |
| Backend API | Render (Web Service) | `server` | Python `3.11.18` | [server/main.py](server/main.py), [server/requirements.txt](server/requirements.txt) |
| CI Pipeline | GitHub Actions | `/` | Ubuntu `24.04` | [.github/workflows/ci.yml](.github/workflows/ci.yml) |

### Build & Start Commands

- **Frontend (Vercel):**
  - Install command: `npm ci`
  - Build command: `npm run build`
  - Output directory: `dist`
  - SPA Routing: [client/vercel.json](client/vercel.json) rewrites `/(.*)` to `/`.
- **Backend (Render):**
  - Build command: `pip install -r requirements.txt`
  - Start command: `uvicorn main:app --host 0.0.0.0 --port $PORT`
  - Health check endpoint: `GET /` (returns HTTP `200` with `{"app": "StackPilot Platform Control Engine", "status": "active_operational"}`).

---

## 2. Environment Variables (Names Only)

### Backend (`server` — Render Environment)

**Required:**

- `DATABASE_URL` — PostgreSQL connection string used by `psycopg2` connection pool (`minconn=2`, `maxconn=10`) and [server/migrate_metrics_columns.py](server/migrate_metrics_columns.py).
- `GROQ_API_KEY` — Groq API key for AI inference.
- `FIREBASE_SERVICE_ACCOUNT_KEY` — Full Firebase Admin SDK service account JSON string for ID token verification.
- `ENVIRONMENT` — Set to `production` (alternatively `ENV` or `APP_ENV`) so default CORS excludes localhost origins.
- `CORS_ALLOWED_ORIGINS` — Comma-separated explicit allowed origins (e.g. `https://stack-pilot-agentic.vercel.app`). Note: wildcard `*` and invalid non-HTTP(S) entries are rejected; if set with no valid origins, CORS fails closed (`[]`).

**Optional / Operational Tuning:**

- `GITHUB_TOKEN` — Optional GitHub personal access token for Repository Copilot REST API calls. Raises GitHub REST API quota from `60 req/hr` (unauthenticated shared IP) to `5,000 req/hr`. Use a read-only fine-grained token limited to public repository metadata, store only in Render/local `.env` (gitignored), and never commit or expose in client bundles or logs.
- `PREFER_IPV4` — Default `false` (keep `false` in production). Set `true` only on local development hosts where unreachable IPv6 `AAAA` routes stall TCP connects; binds per-client HTTP/DB connections dynamically via IPv4 while preserving hostname TLS certificate verification.
- `GROQ_TIMEOUT_SECONDS` — Default `30.0`.
- `GROQ_CONNECT_TIMEOUT_SECONDS` — Default `5.0`.
- `GROQ_MAX_RETRIES` — Default `0` (prevents multi-retry latency amplification past gateway timeouts).
- `FIREBASE_HTTP_TIMEOUT_SECONDS` — Default `10.0`.
- `DB_CONNECT_TIMEOUT_SECONDS` — Default `5`.
- `DB_POOL_LIVENESS_ATTEMPTS` — Default `3`.
- `MAX_PDF_UPLOAD_BYTES` — Default `5242880` (`5 * 1024 * 1024`).
- `MAX_JSON_BODY_BYTES` — Default `262144` (`256 * 1024`).
- `MAX_PDF_PAGES` — Default `25`.
- `MAX_PDF_TEXT_CHARS` — Default `30000`.
- `MAX_CODE_CHARS` — Default `30000`.
- `MAX_ERROR_LOG_CHARS` — Default `12000`.
- `MAX_GOAL_CHARS` — Default `1000`.
- `MAX_REPO_URL_CHARS` — Default `500`.
- `MAX_LANGUAGE_CHARS` — Default `64`.
- `MAX_SYNC_FIELD_CHARS` — Default `255`.
- `MAX_CONCURRENT_AI_REQUESTS` — Default `8`.
- `AI_CONCURRENCY_ACQUIRE_TIMEOUT` — Default `0.25`.
- `AI_RATE_LIMIT_REQUESTS` — Default `30` (`0` disables).
- `AI_RATE_LIMIT_WINDOW_SECONDS` — Default `60`.

### Frontend (`client` — Vercel Build/Runtime Environment)

**Required:**

- `VITE_FIREBASE_API_KEY`
- `VITE_FIREBASE_AUTH_DOMAIN`
- `VITE_FIREBASE_PROJECT_ID`
- `VITE_FIREBASE_STORAGE_BUCKET`
- `VITE_FIREBASE_MESSAGING_SENDER_ID`
- `VITE_FIREBASE_APP_ID`

**Recommended:**

- `VITE_API_BASE_URL` — Explicit backend origin URL without trailing slash (defaults to `https://stackpilot-oom6.onrender.com` if omitted).

---

## 3. Database Backup & Migration Procedure

[server/migrate_metrics_columns.py](server/migrate_metrics_columns.py) adds `duration_ms INT DEFAULT NULL` and `success BOOLEAN DEFAULT NULL` to the `sessions` table. It is **not** executed automatically on application startup.

### Key Safety Properties

- **Idempotent:** Uses `ADD COLUMN IF NOT EXISTS` inside an explicit transaction (`conn.commit()`).
- **Atomic & Rollback-Safe:** Both `ALTER TABLE` statements run in a single transaction and roll back on error with sanitized error reporting (`type(e).__name__`).
- **Existing Data Preserved:** Both columns use `DEFAULT NULL`; existing rows keep historical metrics while legacy queries handle `NULL` values (`success IS TRUE OR success IS NULL`).
- **Two-Way Compatibility:** [server/main.py](server/main.py) detects column presence once at startup via `init_db()` (`HAS_METRICS_COLUMNS`):
  - Before migration (`HAS_METRICS_COLUMNS = False`): analytics return `"—"` for `avg_latency` and `optimization_yield`, and session logging omits the two columns.
  - After migration (`HAS_METRICS_COLUMNS = True`): backend restart refreshes `HAS_METRICS_COLUMNS` to enable full metrics recording and reporting.

### Migration Sequence

1. **Take a PostgreSQL backup/snapshot** using your managed database provider before running any schema change.
2. **Ensure `DATABASE_URL` points to the target database** (in Render shell / deployment job).
3. **Run migration manually:**
   ```bash
   python server/migrate_metrics_columns.py
   ```
4. **Confirm output:** Expect exit code `0` and `SUCCESS: Verified columns in sessions table: ...` plus `Migration completed successfully.`.
5. **Restart or deploy the backend service** after migration so `init_db()` refreshes `HAS_METRICS_COLUMNS = True`.

---

## 4. Deployment Sequence (Staging / Production Approval Required)

Do **not** deploy directly from unreviewed feature branches; follow standard PR & CI gates:

1. Ensure feature branch (`fix/stackpilot-existing-issues`) passes local verification and remote GitHub Actions CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)).
2. Open a Pull Request from `fix/stackpilot-existing-issues` into `main`, review changes, and wait for required status checks to pass before merging to `main`.
3. Verify Render environment variables (`ENVIRONMENT=production`, `CORS_ALLOWED_ORIGINS`, `DATABASE_URL`, `GROQ_API_KEY`, `FIREBASE_SERVICE_ACCOUNT_KEY`, `GITHUB_TOKEN`).
4. Take a database backup/snapshot and run `python server/migrate_metrics_columns.py` against the target database.
5. Deploy backend on Render (`uvicorn main:app --host 0.0.0.0 --port $PORT`) and confirm startup logs show Firebase initialization, database provisioning, and active metrics columns.
6. Verify Vercel environment variables (`VITE_FIREBASE_*`, `VITE_API_BASE_URL`) and trigger/confirm Vercel frontend build (`npm ci`, `npm run build`, output `dist`).

---

## 5. Rollback Plan

- **Frontend Rollback (Vercel):** Immediately promote the previous passing production deployment in the Vercel dashboard.
- **Backend Rollback (Render):** Roll back Render to the prior deployment commit (`main` before merge). Because both new `sessions` columns (`duration_ms`, `success`) are nullable (`DEFAULT NULL`), previous backend versions remain schema-compatible (`HAS_METRICS_COLUMNS` or legacy columns still function cleanly) without dropping columns during emergency rollback.
- **Database Restore:** Only restore the pre-migration snapshot if broader data corruption occurred; simply reverting application code does **not** require reverting the nullable column additions.

---

## 6. Post-Deploy Verification Checklist

1. **Public Health Check:** `GET /` on the Render URL returns HTTP `200` with `active_operational` status and no CORS errors from the Vercel origin.
2. **CORS Enforcement:** Preflight `OPTIONS` and `POST` from the production Vercel origin return `Access-Control-Allow-Origin`; unknown origins do not receive an allow header.
3. **Authentication Flow:** Sign in cleanly (Email/Password, Google, or GitHub OAuth) -> confirm `/api/sync-user` returns `200` and Dashboard loads `/api/dashboard-analytics/<uid>`.
4. **Core AI Tools (Authenticated):**
   - **Debug Assistant (`/debug`):** Submit valid error + code -> `200` response rendered safely.
   - **Code Explain (`/explain`):** Submit valid snippet -> `200` explanation rendered.
   - **Review Resume (`/resume`):** Upload a small valid PDF -> `200` feedback rendered; confirm oversized payload is rejected with `413`.
   - **Repository Copilot (`/repo-copilot`):** Analyze a public GitHub repository -> `200` architecture breakdown rendered.
5. **Metrics Activation:** Refresh Dashboard after tool runs -> confirm telemetry stream updates and `avg_latency` / `optimization_yield` populate cleanly.

---

## 7. Known Accepted Risks & Operational Caveats

- **Frontend `npm audit` Transitive / Breaking Findings (`6` total: `4` high, `2` moderate, `0` critical):**
  - `firebase` (`12.19.0`) -> `@firebase/firestore` -> `@grpc/grpc-js` (`<=1.13.5`, high `GHSA-m9gg-hp2v-232j` / low `GHSA-f596-whhp-79r4`): Node/gRPC server-side Firestore certificate verification chain; the frontend uses Firebase Auth only (`getAuth`, `GoogleAuthProvider`, `GithubAuthProvider`), and `npm audit fix` suggests a breaking major downgrade to `firebase@9.14.0`.
  - `@tailwindcss/typography` -> `postcss-selector-parser` (`<6.1.5`, moderate `GHSA-rj75-hqrm-r3gf`): CSS build-time selector parser complexity, not client runtime exposure; non-breaking patch unavailable under `@tailwindcss/typography@^0.5.20` (audit suggests downgrade to `0.5.4`).
- **Python Security Audit:** Verified `pip_audit -r server/requirements.txt --no-deps --disable-pip` reports zero known vulnerabilities in pinned runtime packages.
- **Per-Process In-Memory Limits:** `ai_concurrency_semaphore` (`MAX_CONCURRENT_AI_REQUESTS=8`) and `_rate_limit_buckets` (`AI_RATE_LIMIT_REQUESTS=30` per `60s`) are per-worker process controls; scaling Render to multiple worker processes/instances scales these per worker rather than globally unless fronted by shared Redis state.
- **Request Cancellation Semantics:** Aborting a frontend `fetch` cancels client-side waiting and stale UI commits; synchronous upstream SDK/HTTP calls already running in FastAPI worker threads complete or time out server-side up to their configured bounds (`GROQ_TIMEOUT_SECONDS=30.0`, `MAX_GITHUB_TOTAL_DURATION_SECONDS=20.0`).
