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

## Post-Optimization Iteration 1 (Local PostgreSQL + Native `bcrypt` + Query/Index Fixes)

**Recorded:** 2026-12-28T19:09:58Z  
**Re-run command:**
```bash
NODE_ENV=production node dist/src/server.js
node scripts/load-test.mjs --base-url http://127.0.0.1:5050 --duration 8 --concurrency 30 --stress 75 --users 30
```
**Changes Evaluated Since Baseline:**
- **Auth CPU offloading (`src/utils/password.ts`):** Replaced pure-JS `bcryptjs` (`salt_round = 12`) with native C++ `bcrypt` (`salt_round = 10`).
- **Query & index optimizations:** Removed redundant `user.findUnique` in `createExpense` (`src/services/expense.service.ts`), deduplicated `expense.groupBy` in `getMonthlyAnalytics` (`src/services/analytics.service.ts`), and added composite `@@index([userId, date])` on `Expense` and `Income` (`prisma/schema.prisma`).
- **Server & runtime (`src/app.ts`, `src/server.ts`, `package.json`):** Gated `morgan("dev")` to `NODE_ENV !== "production"`, added `SELECT 1` DB check on `GET /health`, added graceful shutdown, and fixed `dist/src/server.js` entrypoint.
- **Database:** Local PostgreSQL (`localhost:5432/mydb`, all 10 migrations applied). *(Note: An intermediate run against remote Neon `us-east-2` showed ~500 ms/hop WAN RTT and `500` errors on `$transaction` read endpoints under concurrency.)*

### 1. Rate Limiter Capacity (Single IP)

| Limiter | Test Input | Observed Responses |
|---|---|---|
| `authReqLimiter` | 8 failed `POST /api/v1/auth/login` requests from 1 IP | `[401, 401, 401, 401, 401, 429, 429, 429]` |
| `globalLimiter` | 110 `GET /health` requests from 1 IP | `200`: 100, `429`: 10 |

### 2. Endpoint Throughput & Latency Comparison (Multi-IP)

*Phase 2 seeding:* 30 virtual users, 5 categories, 150 expenses, 60 incomes in `7.33s`.

| Scenario | Baseline RPS | New RPS | RPS Change | Baseline p95 (ms) | New p95 (ms) | p95 Change | Error Rate |
|---|---:|---:|---:|---:|---:|---:|---:|
| `GET /health` (c=30) | 678.44 | **1,138.26** | +67.8% | 66.51 | **43.85** | -34.1% | 0% |
| `GET /api/v1/expenses?page=1&limit=10` (c=30) | 289.39 | **479.58** | +65.7% | 121.10 | **88.97** | -26.5% | 0% |
| `POST /api/v1/expenses` (c=30) | 266.06 | **375.83** | +41.3% | 134.75 | **109.02** | -19.1% | 0% |
| `GET /api/v1/analytics/summary` (c=30) | 199.48 | **348.10** | +74.5% | 168.69 | **117.96** | -30.1% | 0% |
| Mixed workload (c=30) | 245.33 | **415.50** | +69.4% | 224.83 | **117.79** | -47.6% | 0% |
| Mixed workload stress (c=75) | 264.34 | **403.95** | +52.8% | 488.78 | **295.33** | -39.6% | 0% |
| `POST /api/v1/auth/login` (c=5) | 1.22 | **29.63** | ~24.3x | 4,295.55 | **265.32** | -93.8% | 0% |
| `POST /api/v1/auth/login` (c=20) | 1.26 | **30.23** | ~24.0x | 15,893.27 | **982.56** | -93.8% | 0% |

### 3. Detailed Iteration 1 Metrics

| Scenario | Concurrency | Duration | Requests | RPS | Error Rate | Min (ms) | Avg (ms) | p50 (ms) | p90 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `GET /health` | 30 | 8.02s | 9,129 | **1,138.26** | 0% | 9.06 | 26.31 | 24.21 | 38.72 | 43.85 | 55.79 | 140.12 |
| `GET /api/v1/expenses?page=1&limit=10` | 30 | 8.04s | 3,855 | **479.58** | 0% | 39.24 | 62.41 | 57.90 | 77.58 | 88.97 | 172.80 | 268.89 |
| `POST /api/v1/expenses` | 30 | 8.05s | 3,027 | **375.83** | 0% | 35.93 | 79.57 | 76.45 | 99.75 | 109.02 | 133.14 | 163.34 |
| `GET /api/v1/analytics/summary` | 30 | 8.06s | 2,804 | **348.10** | 0% | 53.72 | 85.93 | 82.56 | 105.02 | 117.96 | 139.40 | 184.92 |
| Mixed workload (c=30) | 30 | 8.04s | 3,341 | **415.50** | 0% | 25.36 | 72.01 | 66.61 | 102.03 | 117.79 | 145.41 | 210.40 |
| Mixed workload stress (c=75) | 75 | 8.11s | 3,275 | **403.95** | 0% | 72.29 | 184.45 | 166.86 | 251.44 | 295.33 | 697.55 | 738.08 |
| `POST /api/v1/auth/login` (c=5) | 5 | 8.17s | 242 | **29.63** | 0% | 121.84 | 167.22 | 142.37 | 246.38 | 265.32 | 289.05 | 308.35 |
| `POST /api/v1/auth/login` (c=20) | 20 | 8.60s | 260 | **30.23** | 0% | 515.83 | 656.35 | 619.06 | 760.76 | 982.56 | 1,168.07 | 1,209.57 |

### 4. Remaining Bottlenecks Observed in Iteration 1

1. **DB saturation above ~415 RPS mixed:** Increasing mixed concurrency from `30` to `75` produced slightly lower RPS (`415.50` → `403.95`) while p95 latency grew `2.5x` (`117.79ms` → `295.33ms`), indicating DB connection pool (`pg` default `max: 10` in `src/config/lib.ts`) and uncached read saturation.
2. **Every read hits PostgreSQL:** Repeated reads (`GET /categories`, `GET /users/me`, `GET /expenses`, `GET /income`, `GET /analytics/summary`) still hit PostgreSQL on every request, and `getExpense` / `getMonthlyAnalytics` still wrap read queries in `prisma.$transaction([...])`.
3. **Auth CPU ceiling (~30 RPS):** `POST /api/v1/auth/login` plateaus around `30 RPS` between `c=5` and `c=20` due to `bcrypt` (`salt_round = 10`) on the libuv threadpool.
4. **In-memory rate limiting & `trust proxy`:** `express-rate-limit` still uses default in-memory storage (Upstash Redis credentials exist in `.env` but are not yet integrated).

---

## Post-Optimization Iteration 2 (Caching + Parallel Reads + Pool Tuning + Hardening)

**Recorded:** 2026-12-28T20:44:29Z  
**Re-run command (L1 local cache benchmark):**
```bash
NODE_ENV=production TRUST_PROXY=1 REDIS_ENABLED=false node dist/src/server.js
node scripts/load-test.mjs --base-url http://127.0.0.1:5050 --duration 8 --concurrency 30 --stress 75 --users 30
```
**Changes Evaluated Since Iteration 1:**
- **L1 + L2 Caching (`src/config/cache.ts`, `src/config/cache-keys.ts`):** Added bounded `lru-cache` (L1) + fail-open `@upstash/redis` (L2) with O(1) epoch invalidation across `categories`, `users/me` profile & `monthlyBudget`, `analytics/summary`, and canonical `expenses` pages (`limit` capped at 100).
- **Parallel DB Reads & Pool Sizing (`src/config/lib.ts`, `expense.service.ts`, `analytics.service.ts`):** Replaced read-only `prisma.$transaction([...])` with `Promise.all([...])` and configured explicit `pg.Pool` (`max: 20`, `connectionTimeoutMillis: 5000`, `idleTimeoutMillis: 30000`).
- **Rate Limiter & Security Hardening (`src/utils/rate.limiter.ts`, `src/app.ts`, `src/controllers/auth.controller.ts`):** Added `UpstashRateLimitStore` (`passOnStoreError: true`), exempted `/health` from `globalLimiter`, made `trust proxy` env-driven (`TRUST_PROXY`), set `Cache-Control: private, no-store` on `/api/v1/*`, and fixed `NODE_ENV === "production"` cookie flag casing.

### 1. Throughput & Latency Comparison vs. Iteration 1 (`REDIS_ENABLED=false`, Local DB)

| Scenario | Iter 1 RPS | Iter 2 RPS | RPS Change | Iter 1 p95 (ms) | Iter 2 p95 (ms) | p95 Change | Error Rate |
|---|---:|---:|---:|---:|---:|---:|---:|
| `GET /health` (c=30) | 1,138.26 | **900.35** | -20.9% | 43.85 | **60.71** | +38.4% | 0% |
| `GET /api/v1/expenses?page=1&limit=10` (c=30) | 479.58 | **961.48** | **+100.5%** | 88.97 | **45.11** | **-49.3%** | 0% |
| `POST /api/v1/expenses` (c=30) | 375.83 | **241.09** | -35.9% | 109.02 | **177.95** | +63.2% | 0% |
| `GET /api/v1/analytics/summary` (c=30) | 348.10 | **917.99** | **+163.7%** | 117.96 | **70.40** | **-40.3%** | 0% |
| Mixed workload (c=30) | 415.50 | **442.21** | **+6.4%** | 117.79 | **113.03** | **-4.0%** | 0% |
| Mixed workload stress (c=75) | 403.95 | **549.13** | **+35.9%** | 295.33 | **246.71** | **-16.5%** | 0% |
| `POST /api/v1/auth/login` (c=5) | 29.63 | **19.70** | -33.5% | 265.32 | **391.32** | +47.5% | 0% |
| `POST /api/v1/auth/login` (c=20) | 30.23 | **23.50** | -22.3% | 982.56 | **1,128.23** | +14.8% | 0% |

*Note on remote Upstash REST (`REDIS_ENABLED=true` against `upstash.io` from local machine):* When `UpstashRateLimitStore` + L2 REST ran synchronously over WAN HTTPS, `GET /health` stayed at `822.75 RPS` (exempt from `globalLimiter`), while `globalLimiter` WAN RTT capped `GET /expenses` at `79.13 RPS` (`p95 856.8ms`) and `GET /analytics/summary` at `38.87 RPS` (`p95 1,507.8ms`, with occasional fail-open timeouts at `1500ms`). Use `REDIS_ENABLED=false` for single-instance local runs or co-locate Redis/Upstash in the same region as the API server.
