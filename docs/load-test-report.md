# Load Test & Performance Report

This document tracks the load capacity, latency profile, and bottlenecks of the **Expense Tracker API** across optimization iterations.

- **Load test script:** `scripts/load-test.mjs`
- **Re-run command:**
  ```bash
  node scripts/load-test.mjs --base-url http://127.0.0.1:5000 --duration 8 --concurrency 30 --stress 75 --users 30
  ```

---

## Baseline (Pre-Optimization)

**Recorded:** 2026-12-26T19:54:21Z  
**Runtime & Environment:**
- **API Server:** Node.js `v26.14.0`, compiled Express `5.2.1` (`dist/src/server.js`)
- **Database:** Local PostgreSQL `18.7` (`127.0.0.1:55432`, `max_connections=100`), Prisma `7.8.0` + `@prisma/adapter-pg`
- **Seeded Dataset:** 30 virtual users, 5 categories, 150 expenses (5/user), 60 incomes (2/user)
- **Rate-Limit Handling:** Phase 1 tested single-IP enforcement directly. Phases 2–3 rotated `X-Forwarded-For` headers (honored by `app.set("trust proxy", 1)`) to measure true backend/DB capacity across simulated users.

### 1. Rate Limiter Capacity (Single IP)

| Limiter | Rule (`src/utils/rate.limiter.ts`) | Test Input | Observed Responses |
|---|---|---|---|
| `authReqLimiter` | 5 requests / 15 min per IP (`/register`, `/login`; reset on successful login) | 8 failed `POST /api/v1/auth/login` requests from 1 IP | `[401, 401, 401, 401, 401, 429, 429, 429]` |
| `globalLimiter` | 100 requests / 15 min per IP (all routes) | 110 `GET /health` requests from 1 IP | `200`: 100, `429`: 10 |

### 2. Endpoint Throughput & Latency (Multi-IP)

| Scenario | Concurrency | Duration | Requests | RPS | Error Rate | Min (ms) | Avg (ms) | p50 (ms) | p90 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `GET /health` (Express + middleware baseline) | 30 | 8.03s | 5,446 | **678.44** | 0% | 14.43 | 44.11 | 39.08 | 62.70 | 66.51 | 74.69 | 86.68 |
| `GET /api/v1/expenses?page=1&limit=10` | 30 | 8.07s | 2,334 | **289.39** | 0% | 65.06 | 103.24 | 101.02 | 116.43 | 121.10 | 128.51 | 196.65 |
| `POST /api/v1/expenses` | 30 | 8.07s | 2,146 | **266.06** | 0% | 63.79 | 112.30 | 111.95 | 128.85 | 134.75 | 147.10 | 165.92 |
| `GET /api/v1/analytics/summary` | 30 | 8.10s | 1,616 | **199.48** | 0% | 90.04 | 149.68 | 149.85 | 164.18 | 168.69 | 177.62 | 243.82 |
| Mixed workload (35% list exp, 20% create exp, 15% analytics, 10% list inc, 10% create inc, 5% patch exp, 5% profile) | 30 | 8.09s | 1,985 | **245.33** | 0% | 37.29 | 121.71 | 111.96 | 183.29 | 224.83 | 328.54 | 382.12 |
| Mixed workload (stress) | 75 | 8.18s | 2,162 | **264.34** | 0% | 105.64 | 281.42 | 257.24 | 395.70 | 488.78 | 570.69 | 650.39 |
| `POST /api/v1/auth/login` (low concurrency) | 5 | 8.18s | 10 | **1.22** | 0% | 3,878.98 | 4,087.01 | 3,885.61 | 4,293.78 | 4,295.55 | 4,295.55 | 4,295.55 |
| `POST /api/v1/auth/login` (stress, 30s timeout) | 20 | 15.90s | 20 | **1.26** | 0% | 15,552.08 | 15,785.18 | 15,850.37 | 15,893.12 | 15,893.27 | 15,895.17 | 15,895.17 |

*Note on auth event-loop spillover:* In an earlier run with a 15s client timeout at concurrency 20 on `POST /api/v1/auth/login`, all 20 login requests timed out (`15,017ms` avg), and the uncancelled password comparisons continued starving the Node.js event loop, inflating the first 30 subsequent `GET /api/v1/expenses` requests to `822–1,056 ms`.

### 3. Summary of Current Capacity Limits & Bottlenecks

1. **Authentication Ceiling (~1.25 RPS total)**
   - `src/utils/password.ts` uses pure-JS `bcryptjs` with `salt_round = 12` on the Node.js main thread.
   - Because comparisons/hashes share the single event loop, throughput stays flat at ~1.25 RPS while latency scales linearly with concurrency (`~4.1s` at c=5, `~15.8s` at c=20). A burst of logins or registrations stalls all other endpoints.
2. **Database & Query Saturation (~264 RPS mixed ceiling)**
   - Raising mixed concurrency from `30` to `75` yielded only **+7.7% RPS** (`245.33` → `264.34`) while more than doubling median latency (`111.96ms` → `257.24ms`).
   - **No caching layer:** Repeated reads (`GET /categories`, `GET /users/me`, `GET /expenses`, `GET /analytics/summary`) hit PostgreSQL on every request.
   - **Extra roundtrips in `createExpense` (`src/services/expense.service.ts`):** Performs 3 sequential queries (`user.findUnique`, `category.findUnique`, `expense.create`) per write.
   - **Redundant & unindexed analytics queries (`src/services/analytics.service.ts`):** Runs `category.findMany()` plus a 5-query `$transaction` where the two `expense.groupBy` queries are identical when no `category` filter is passed; `Expense` and `Income` only index `[userId]` without `(userId, date)` composite indexes.
3. **Security & Reliability Gaps Under Load**
   - **Rate-limit bypass via `X-Forwarded-For`:** `app.set("trust proxy", 1)` in `src/app.ts` allows direct clients (or misconfigured proxies) to spoof `X-Forwarded-For` and bypass both `globalLimiter` and `authReqLimiter`.
   - **In-memory rate-limit store:** `express-rate-limit` uses default in-memory storage (resets on restart, doesn't share across instances).
   - **Unvalidated request bodies on several write routes:** `addIncomeController` (`src/controllers/income.controller.ts`), `updateExpenseById` (`src/controllers/expense.controller.ts`), and `newCategory` (`src/controllers/category.controller.ts`) pass `req.body` directly to services without running their Zod schemas (`incomeInput`, `ExpenseUpdateSchema`, `CategorySchema`).
   - **Synchronous request logging:** `morgan("dev")` writes to stdout on every request, adding overhead under high RPS.
   - **Build entry mismatch:** `package.json` points `"main"` and `"start"` to `dist/server.js`, while `tsc` emits `dist/src/server.js`.

---

## Target Improvements & Post-Optimization Results *(Pending)*

Planned areas to evaluate and benchmark in the next iteration:
- **Caching** (e.g., categories, user profile, expense lists, analytics summaries + cache invalidation on writes)
- **Auth & CPU Offloading** (non-blocking password hashing / worker threads / cost tuning)
- **Security Hardening** (rate-limiter hardening, Zod validation coverage, proxy/header trust, token/session improvements)
- **Database & Query Optimization** (eliminating redundant queries, composite indexes `(userId, date)`, connection pool tuning)

| Scenario | Baseline RPS | New RPS | Baseline p95 (ms) | New p95 (ms) | Notes |
|---|---:|---:|---:|---:|---|
| `GET /health` | 678.44 | _TBD_ | 66.51 | _TBD_ | |
| `GET /api/v1/expenses?page=1&limit=10` | 289.39 | _TBD_ | 121.10 | _TBD_ | |
| `POST /api/v1/expenses` | 266.06 | _TBD_ | 134.75 | _TBD_ | |
| `GET /api/v1/analytics/summary` | 199.48 | _TBD_ | 168.69 | _TBD_ | |
| Mixed workload (c=30) | 245.33 | _TBD_ | 224.83 | _TBD_ | |
| Mixed workload stress (c=75) | 264.34 | _TBD_ | 488.78 | _TBD_ | |
| `POST /api/v1/auth/login` (c=5) | 1.22 | _TBD_ | 4,295.55 | _TBD_ | |
| `POST /api/v1/auth/login` (c=20) | 1.26 | _TBD_ | 15,893.27 | _TBD_ | |
