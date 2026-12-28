# Caching & Distributed Rate-Limiting Research: Expense Tracker Backend

## 1. Executive Summary

Load testing in [docs/load-test-report.md](file:///c:/web_dev_files/Projects/Expense-Tracker-Backend/docs/load-test-report.md) shows that after Iteration 1 (native `bcrypt` with `salt_round = 10`, composite `@@index([userId, date])`, and deduplicated `groupBy`), **every read endpoint still hits PostgreSQL on every request** through a default `node-postgres` (`pg`) pool of `max: 10` connections (`src/config/lib.ts:5-7`). Mixed-workload throughput saturates at **~415.50 RPS** (`c=30`) and slightly regresses to **403.95 RPS** at `c=75` while `p95` latency jumps **2.5x** (`117.79 ms` -> `295.33 ms`). In that mixed benchmark, **65% of traffic is reads** (`35%` `GET /expenses`, `15%` `GET /analytics/summary`, `10%` `GET /income`, `5%` `GET /users/me`).

At the same time:
- Upstash Redis credentials (`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`) are already provisioned in `.env:8-9` (though not yet documented in `.env.example:1-7` or installed in `package.json:29-46`).
- `express-rate-limit` (`^8.5.2`, `package.json:38`) still uses its default in-memory `MemoryStore` (`src/utils/rate.limiter.ts:3-16`), and `app.set("trust proxy", 1)` (`src/app.ts:17`) exposes `globalLimiter` and `authReqLimiter` to `X-Forwarded-For` spoofing when direct traffic is not behind a header-overwriting reverse proxy.
- Because `UPSTASH_REDIS_REST_URL` is a **remote HTTP/REST** endpoint rather than a local TCP Redis daemon, naive read-through caching to Upstash on every request can add WAN HTTPS RTT that rivals or exceeds local PostgreSQL (`~24–86 ms` total request latency in Iteration 1). A **two-tier (L1 in-process LRU + L2 Upstash Redis) hybrid cache** for hot global/user metadata combined with **L2 Upstash Redis (or L1+L2 with O(1) version-key invalidation)** for analytics and lists resolves both local latency and multi-instance consistency, while **fail-open** timeouts guarantee Redis outages never degrade availability.

---

## 2. Complete Endpoint & Database Operation Inventory

All routes are mounted in `src/app.ts:27-51` behind `globalLimiter` (`src/app.ts:24`) and `cookieParser()` (`src/app.ts:25`). Protected routes pass through `protectedRoute` (`src/middleware/auth.guard.ts:6-24`), which performs stateless HS256 JWT verification (`src/utils/token.ts:22-28`) with **0 DB queries**.

| Domain | Endpoint | Auth / Limiter | Exact DB Operations (File & Lines) | Load-Test Hotness (`docs/load-test-report.md`) | Cacheability |
|---|---|---|---|---|---|
| **Health** | `GET /health` (`src/app.ts:34-46`) | Public; hit by `globalLimiter` (`src/app.ts:24`) | `prisma.$queryRaw\`SELECT 1\`` (`src/app.ts:36`) | **1,138.26 RPS** (`c=30`, `p95=43.85 ms`, baseline) | **Do not cache** (must reflect live DB health; decouple `/live` vs `/ready` and exempt from rate limiter) |
| **Health** | `GET /start` (`src/app.ts:47-51`) | Public; hit by `globalLimiter` | None (static JSON) | Not benchmarked | Static response; optionally `Cache-Control: public, max-age=300` |
| **Auth** | `POST /api/v1/auth/register` (`src/routes/auth.routes.ts:7`) | Public; `authReqLimiter` | 2x `user.findFirst` (email, username) + `bcrypt.hash` + `user.create` (`src/services/auth.service.ts:9-44`) | Setup phase only | **Never cache** |
| **Auth** | `POST /api/v1/auth/login` (`src/routes/auth.routes.ts:8`) | Public; `authReqLimiter` | `user.findFirst` (`OR: [email, username]`) + `bcrypt.compare` (`src/services/auth.service.ts:47-68`) | **29.63 RPS** (`c=5`), **30.23 RPS** (`c=20`, `p95=982.56 ms`) — CPU-bound (`bcrypt`) | **Never cache** (security + `bcrypt` bottleneck) |
| **Auth** | `POST /api/v1/auth/logout` (`src/routes/auth.routes.ts:9`) | Public (no `protectedRoute`) | None; clears `accessToken` cookie (`src/controllers/auth.controller.ts:44-55`) | Not benchmarked | **Never cache** (optional Redis JTI/version revocation) |
| **User** | `GET /api/v1/users/me` (`src/routes/user.routes.ts:8`) | `protectedRoute` | `user.findUnique({ select: fullName, username, email, monthlyBudget, currency })` (`src/services/user.service.ts:5-16`) | **5%** of mixed workload (~21 RPS at `c=30`) | **Tier 2: High** (per-user key; small payload; also fuels `monthlyBudget` in analytics) |
| **User** | `PATCH /api/v1/users/me` (`src/routes/user.routes.ts:9`) | `protectedRoute` | Optional `bcrypt.hash` + `user.update` (`src/services/user.service.ts:18-28`) | Write | **Mutation** — invalidates user profile/budget + user analytics |
| **Category** | `GET /api/v1/categories` (`src/routes/category.routes.ts:11`) | `protectedRoute` | `category.findMany()` (`src/services/category.service.ts:24-30`) | Also called internally on **every** `GET /analytics/summary` (`src/services/analytics.service.ts:11`) | **Tier 1: Highest** (global shared lookup table; tiny payload; near-static) |
| **Category** | `POST /api/v1/categories` (`src/routes/category.routes.ts:10`) | `protectedRoute` | `category.findUnique` + `category.create` (`src/services/category.service.ts:5-23`) | Write (rare) | **Mutation** — invalidates global categories cache |
| **Category** | `PATCH /api/v1/categories/:id` (`src/routes/category.routes.ts:12`) | `protectedRoute` | `category.update` (`src/services/category.service.ts:31-43`) | Write (rare) | **Mutation** — invalidates global categories + analytics/expense name views |
| **Category** | `DELETE /api/v1/categories/:id` (`src/routes/category.routes.ts:13`) | `protectedRoute` | `category.delete` (`src/services/category.service.ts:44-54`) | Write (rare) | **Mutation** — invalidates global categories + analytics/expense caches |
| **Expense** | `GET /api/v1/expenses` (`src/routes/expense.routes.ts:12`) | `protectedRoute` | `$transaction([expense.findMany, expense.count])` with up to 9 filter/pagination params (`src/services/expense.service.ts:40-96`) | **479.58 RPS** isolated (`c=30`, `p95=88.97 ms`); **35%** of mixed workload | **Tier 4: Selective** (normalized key + user epoch version; high key cardinality on free-text/date filters) |
| **Expense** | `POST /api/v1/expenses` (`src/routes/expense.routes.ts:10`) | `protectedRoute` | `category.findUnique` + `expense.create` (`src/services/expense.service.ts:25-38`) | **375.83 RPS** isolated (`c=30`); **20%** of mixed workload | **Mutation** — can read category validation from Tier 1 cache; bumps user expense + analytics versions |
| **Expense** | `PATCH /api/v1/expenses/:id` (`src/routes/expense.routes.ts:13`) | `protectedRoute` | `expense.findUnique` + `expense.update` (`src/services/expense.service.ts:97-118`) | **5%** of mixed workload | **Mutation** — bumps user expense + analytics versions |
| **Expense** | `DELETE /api/v1/expenses/:id` (`src/routes/expense.routes.ts:14`) | `protectedRoute` | `expense.findUnique` + `expense.delete` (`src/services/expense.service.ts:120-134`) | Write | **Mutation** — bumps user expense + analytics versions |
| **Income** | `GET /api/v1/income` (`src/routes/income.routes.ts:11`) | `protectedRoute` | `income.findMany` (unpaginated, ordered by `date: "desc"`, 3 user filters `id`, `source`, `description`) (`src/services/income.service.ts:31-54`) | **10%** of mixed workload (~41.5 RPS) | **Tier 4: Selective** (normalized key + user income epoch version; unbounded result size if user has many rows) |
| **Income** | `POST /api/v1/income` (`src/routes/income.routes.ts:10`) | `protectedRoute` | `user.findUnique` + `income.create` (`src/services/income.service.ts:13-28`) | **10%** of mixed workload | **Mutation** — redundant `user.findUnique` replaceable via cached user existence or FK check; bumps user income + analytics versions |
| **Income** | `PATCH /api/v1/income/:id` (`src/routes/income.routes.ts:12`) | `protectedRoute` | `income.findUnique` + `income.update` (`src/services/income.service.ts:55-79`) | Write | **Mutation** — bumps user income + analytics versions |
| **Income** | `DELETE /api/v1/income/:id` (`src/routes/income.routes.ts:13`) | `protectedRoute` | `income.findUnique` + `income.delete` (`src/services/income.service.ts:80-93`) | Write | **Mutation** — bumps user income + analytics versions |
| **Analytics** | `GET /api/v1/analytics/summary` (`src/routes/analytics.routes.ts:7`) | `protectedRoute` | `category.findMany` (`line 11`) + `$transaction([income.aggregate, expense.aggregate, expense.groupBy, user.findUnique])` (`lines 34-48`) + optional `expense.groupBy(take:1)` (`lines 51-59`) = **5–6 DB queries** | **348.10 RPS** isolated (`c=30`, `p95=117.96 ms`, slowest read endpoint); **15%** of mixed workload | **Tier 3 (Primary ROI): Very High** (low key cardinality: `userId + year + month + category`, plain JSON DTO output) |

---

## 3. Prioritized Caching Candidates (Tier List)

### Tier 1 — Global Shared Lookup Data (`Category`) — Highest ROI, Lowest Complexity
- **Why it is #1:** `Category` (`prisma/schema.prisma:26-30`) has no `userId` column—it is global, small, and rarely mutated. Yet `prisma.category.findMany()` runs inside `getAllCategories()` (`src/services/category.service.ts:25`) **and** synchronously on every single `GET /api/v1/analytics/summary` (`src/services/analytics.service.ts:11`), while `prisma.category.findUnique({ where: { id } })` runs on every `POST /api/v1/expenses` (`src/services/expense.service.ts:26`).
- **Expected gain:** Eliminates 1 DB query from **100% of analytics reads** and **100% of `POST /expenses` writes** (`20%` of the mixed workload in `scripts/load-test.mjs:465-481`), plus serves `GET /api/v1/categories` directly from memory/Redis.
- **Storage:** L1 in-process cache (`TTL = 60s` or `300s` with short L1 TTL of `10–30s` if multi-instance) backed by L2 Upstash Redis (`TTL = 1h`). On `POST`/`PATCH`/`DELETE /api/v1/categories`, invalidate Redis key and local L1. (Note: `src/routes/category.routes.ts:11` comments `//does it need protected route?`—even if kept protected, server-side caching still applies uniformly across all users.)

### Tier 2 — User Profile & Budget Metadata (`GET /api/v1/users/me` + `monthlyBudget`)
- **Why it is #2:**
  1. `fetchProfile(id)` (`src/services/user.service.ts:5-16`) selects a tiny fixed projection (`fullName`, `username`, `email`, `monthlyBudget`, `currency`)—never `password`.
  2. `getMonthlyAnalytics` (`src/services/analytics.service.ts:44-47`) runs `prisma.user.findUnique({ select: { monthlyBudget: true } })` inside `$transaction` on every analytics miss.
  3. `addIncome` (`src/services/income.service.ts:13-20`) runs `prisma.user.findUnique({ where: { id: userId } })` solely as a user-existence guard before `income.create`.
- **Expected gain:** Unifying these behind a cached user-profile record (e.g., `user:profile:<userId>`) cuts DB lookups on `GET /users/me`, removes 1 query from `getMonthlyAnalytics`'s `$transaction`, and (if kept as a pre-check rather than relying on PostgreSQL FK `23503`) avoids a DB roundtrip in `addIncome`.
- **TTL & safety:** `TTL = 5–15 min` in L2 Redis (optional short `5–15s` L1). Strictly invalidated on `PATCH /api/v1/users/me` (`src/controllers/user.controller.ts:22-42`). **Never** cache `User.password` (`src/services/auth.service.ts:52` must continue reading directly from DB).

### Tier 3 — Monthly Analytics Summary (`GET /api/v1/analytics/summary`) — Highest Per-Request DB Savings
- **Why it is #3:** At **348.10 RPS** (`p95=117.96 ms`, `docs/load-test-report.md:83`), `getMonthlyAnalytics` is the **most DB-intensive read endpoint**: it executes **5 queries** (or **6** when `?category=` is passed, `src/services/analytics.service.ts:11-59`), holds a `$transaction` connection across 4 queries, and aggregates `Income` and `Expense` tables.
- **Why its cache hit ratio is naturally high:**
  - Low parameter cardinality (`analyticsQuerySchema`, `src/schemas/analytics.schema.ts:2-18`): `month` (`1..12`), `year` (`2000..2100`), optional `category` (lowercased/trimmed). Default requests omit `month`/`year` and resolve to the current calendar month/year.
  - Output (`src/services/analytics.service.ts:80-94`) is already a compact JSON-ready DTO (`number` and `string` fields only, no `Decimal` or `Date` instances).
- **Nuance for write-heavy workloads:** In the synthetic mixed load test (`scripts/load-test.mjs:452-526`), 35% of requests are writes (`20%` `POST /expenses`, `10%` `POST /income`, `5%` `PATCH /expenses`) across 30 users—each write invalidates that user's current-month analytics key. In real student usage (higher read-to-write ratio, viewing historical months, or repeated dashboard refreshes), hit rates are dramatically higher. Even under moderate writes, historical months (`year/month < current`) are **effectively immutable** unless backdated entries are added/edited.
- **TTL:** `TTL = 5–15 min` (current month) / `30–60 min` (past months), paired with version-key invalidation on user mutations.

### Tier 4 — Expense & Income List/Filter Queries (`GET /api/v1/expenses`, `GET /api/v1/income`) — Selective / Conditional
- **`GET /api/v1/expenses`** (`src/services/expense.service.ts:40-96`):
  - **Hotness:** Highest read traffic in load tests (**35%** of mixed workload; **479.58 RPS** isolated). Executes `$transaction([findMany, count])`.
  - **Cache key complexity:** `expenseQuerySchema` (`src/schemas/expense.schema.ts:11-21`) has **9 optional parameters**: `id`, `search`, `category`, `page` (default `1`), `limit` (default `10`), `startDate`, `endDate`, `minAmount`, `maxAmount`. Arbitrary `search` strings and ISO timestamps create unbounded permutation cardinality if cached indiscriminately.
  - **Recommendation:** Cache **only canonical/high-hit shapes** (e.g., default/unfiltered paginated views `page <= 5` without free-text `search`, or normalize all params deterministically) with a short **TTL (`60–120s`)** and O(1) per-user epoch versioning. Also note `expenseQuerySchema` currently allows `limit` without an upper bound (`expense.schema.ts:16`), which should be capped (e.g., `max(100)`) before caching to bound Redis value sizes.
- **`GET /api/v1/income`** (`src/services/income.service.ts:31-54`):
  - **Characteristics:** Single `findMany` query (no `$transaction`, no `count`), `10%` of mixed workload, 3 filter params (`id`, `source`, `description`).
  - **Recommendation:** Lower priority than Analytics and default `GET /expenses` because it is a single indexed query (`@@index([userId, date])`, `prisma/schema.prisma:63`), and because it is currently unpaginated, payload size grows linearly with user history. Cache only if default unfiltered `GET /api/v1/income` (no `id`/`source`/`description`) proves hot under production metrics, with a short `60s` TTL + user income epoch version.

### Tier 0 — What Must **NOT** Be Cached
1. **Authentication endpoints (`POST /api/v1/auth/register`, `login`, `logout`):**
   - `loginUser` (`src/services/auth.service.ts:47-68`) verifies passwords with `bcrypt.compare` (`salt_round = 10`). Caching password verification or user records with password hashes introduces credential-stale/security risks and violates authentication semantics. (Note: `login` throughput ceiling of `~30 RPS` in `docs/load-test-report.md:86-87` is CPU-bound on `bcrypt`, not DB-bound, so DB caching will not raise `login` RPS.)
2. **All write/mutation endpoints (`POST`, `PATCH`, `DELETE`):**
   - Must execute authoritatively against PostgreSQL and trigger cache invalidation afterward.
3. **Database readiness check (`GET /health`):**
   - `src/app.ts:34-46` runs `SELECT 1` to return `200` or `503`. Caching `GET /health` defeats its purpose as a readiness probe (though splitting `/live` [process up, no DB] from `/ready` [live `SELECT 1`] avoids unnecessary DB queries if an orchestrator polls `/live` frequently).
4. **HTTP shared/proxy caching (`Cache-Control: public`) on authenticated routes:**
   - All `/api/v1/*` routes authenticate via `req.cookies.accessToken` (`src/middleware/auth.guard.ts:9`). Per [MDN Web Docs — HTTP Caching](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Caching) and [`Cache-Control`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Cache-Control), personalized/cookie-authenticated responses **must never** be stored in shared caches (`Cache-Control: private` or `no-store` should be set explicitly rather than `Vary: Cookie`, which fragments shared caches and risks cross-user leakage if misconfigured).
   - Express enables weak `ETag` generation by default (`app.set("etag", true)` -> `W/"..."`, per [Express Application Settings](https://expressjs.com/en/4x/api.html#app.settings.table)). Note that weak `ETag` + `304 Not Modified` saves **network bandwidth** only after the controller has already executed DB/Redis work and serialized JSON; it does **not** reduce DB/CPU load unless paired with server-side caching. For financial/mutation-sensitive APIs (`expenses`, `income`, `analytics`, `users/me`), prefer `Cache-Control: private, no-store` (or `private, max-age=0, must-revalidate` if using `ETag`) so stale financial balances are not served from browser disk cache after a mutation.

---

## 4. Cache Key Design & O(1) Invalidation Matrix

### Why Per-User Epoch/Version Keys Beat `KEYS *` and `SCAN` on Upstash REST
Per [Upstash Redis TypeScript SDK docs](https://upstash.com/docs/redis/sdks/ts/overview) and Redis command semantics:
- `KEYS <pattern>` blocks the Redis server and transfers potentially huge arrays—unsuitable for production.
- `SCAN <cursor>` is non-blocking, but over Upstash's **HTTP REST API**, every `SCAN` cursor iteration is a separate HTTPS round-trip (`do { await redis.scan(cursor, ...) } while (cursor !== 0)`), followed by a `DEL` batch. Invalidating `expenses:u123:*` on every `POST /expenses` could take 2–5+ HTTPS roundtrips.
- **Solution — Versioned Namespace (Epoch Bumping):** Store a lightweight integer version counter per domain/user (e.g., `v:exp:<userId>`), read it alongside (or pipelined with) the cache lookup, and embed the version in the data key. On any mutation, execute a single **`INCR`** (`O(1)`, 1 command—or batched in `redis.pipeline()`). Old keys naturally expire via TTL without any `SCAN` or `DEL` fan-out.

### Canonical Key Schema

| Cache Entry | Key Format | Value Stored (JSON) | Default TTL |
|---|---|---|---|
| **Global categories** | `et:v1:cat:all` (or `et:v1:cat:v{catVer}:all`) | `Array<{ id: number; name: string }>` | `3600s` (1h) + explicit `DEL` on category write |
| **User expense epoch** | `et:v1:ver:exp:{userId}` | Integer counter (starts at `1`) | `86400s` (24h, refreshed on `INCR`) |
| **User income epoch** | `et:v1:ver:inc:{userId}` | Integer counter (starts at `1`) | `86400s` (24h, refreshed on `INCR`) |
| **User profile/budget** | `et:v1:usr:{userId}:profile` | `{ fullName, username, email, monthlyBudget: number, currency }` | `600s` (10m) + explicit `DEL` on `PATCH /users/me` |
| **Analytics summary** | `et:v1:ana:{userId}:ev{expVer}:iv{incVer}:cv{catVer}:bv{profileVer}:{year}-{month}:{catNorm}` | Serialized analytics summary DTO | `900s` (15m) |
| **Expense list page** | `et:v1:exp:{userId}:ev{expVer}:cv{catVer}:{canonicalQueryHash}` | `{ expenses: SerializedExpense[], pageRecords: number }` | `120s` (2m) |
| **Income list** | `et:v1:inc:{userId}:iv{incVer}:{canonicalQueryHash}` | `SerializedIncome[]` | `120s` (2m) |

**Key Normalization Rules:**
1. **Analytics `{catNorm}`:** Trim and lowercase `category` (`category?.trim().toLowerCase() || "_all"`), matching `getMonthlyAnalytics` (`src/services/analytics.service.ts:15`). Always resolve explicit numeric `year` and `month` from `analyticsQuerySchema` defaults (`src/schemas/analytics.schema.ts:3-15`) before constructing the key so `?month=12&year=2026` and omitted params share the same key.
2. **Expense/Income `{canonicalQueryHash}`:** Sort validated query keys alphabetically, omit `undefined` fields, normalize `Date` filters (`startDate`, `endDate`) with `.toISOString()`, lowercase `category`/`search`/`source`/`description`, and hash with SHA-256 (e.g., first 16 hex chars) so keys remain fixed-length and free of Redis delimiter (`:`) injection.
3. **Analytics version alternative:** Rather than embedding 4 separate version numbers in the analytics key, `ev` + `iv` + `cv` + `bv` can be collapsed into **two** epoch keys (`et:v1:ver:cat` global + `et:v1:ver:ana:{userId}` per-user analytics epoch bumped by expense, income, and `monthlyBudget` writes), fetched in **1 `MGET` / `pipeline()`** call (`[catVer, anaVer]`). When `PATCH /categories/:id` renames a category, bumping the single global `et:v1:ver:cat` key instantaneously invalidates **all users'** `categorySpending` and `GET /expenses?category=...` caches in **O(1)** (`1` Redis `INCR`) without scanning per-user keys!

### Mutation -> Invalidation Matrix

Every mutation below must invalidate **after** the PostgreSQL write commits (never before, to avoid racing a concurrent reader re-populating stale data).

| Mutation Endpoint | Service Function (`file:line`) | Keys / Versions Invalidated | Cross-Domain Impact Covered |
|---|---|---|---|
| `POST /api/v1/expenses` | `createExpense` (`src/services/expense.service.ts:10`) | `INCR et:v1:ver:exp:{uid}`, `INCR et:v1:ver:ana:{uid}` (1 pipeline) | `GET /expenses`, `GET /analytics/summary` |
| `PATCH /api/v1/expenses/:id` | `updateExpense` (`src/services/expense.service.ts:97`) | `INCR et:v1:ver:exp:{uid}`, `INCR et:v1:ver:ana:{uid}` (1 pipeline) | `GET /expenses`, `GET /analytics/summary` |
| `DELETE /api/v1/expenses/:id` | `deleteExpense` (`src/services/expense.service.ts:120`) | `INCR et:v1:ver:exp:{uid}`, `INCR et:v1:ver:ana:{uid}` (1 pipeline) | `GET /expenses`, `GET /analytics/summary` |
| `POST /api/v1/income` | `addIncome` (`src/services/income.service.ts:6`) | `INCR et:v1:ver:inc:{uid}`, `INCR et:v1:ver:ana:{uid}` (1 pipeline) | `GET /income`, `GET /analytics/summary` |
| `PATCH /api/v1/income/:id` | `updateIncome` (`src/services/income.service.ts:55`) | `INCR et:v1:ver:inc:{uid}`, `INCR et:v1:ver:ana:{uid}` (1 pipeline) | `GET /income`, `GET /analytics/summary` |
| `DELETE /api/v1/income/:id` | `deleteIncome` (`src/services/income.service.ts:80`) | `INCR et:v1:ver:inc:{uid}`, `INCR et:v1:ver:ana:{uid}` (1 pipeline) | `GET /income`, `GET /analytics/summary` |
| `PATCH /api/v1/users/me` | `updateUserProfile` (`src/services/user.service.ts:18`) | `DEL et:v1:usr:{uid}:profile` + if `monthlyBudget !== undefined`: `INCR et:v1:ver:ana:{uid}` (1 pipeline) | `GET /users/me`, `GET /analytics/summary` (`monthlyBudget` comparison) |
| `POST /api/v1/categories` | `createCategory` (`src/services/category.service.ts:5`) | `DEL et:v1:cat:all` + `INCR et:v1:ver:cat` + L1 clear | `GET /categories`, `createExpense` category check, `GET /analytics/summary` |
| `PATCH /api/v1/categories/:id` | `updateCategory` (`src/services/category.service.ts:31`) | `DEL et:v1:cat:all` + `INCR et:v1:ver:cat` + L1 clear | `GET /categories`, `GET /analytics/summary` (category names), `GET /expenses` (category name filter) |
| `DELETE /api/v1/categories/:id` | `deleteCategory` (`src/services/category.service.ts:44`) | `DEL et:v1:cat:all` + `INCR et:v1:ver:cat` + L1 clear | `GET /categories`, `GET /analytics/summary`, `GET /expenses` |

---

## 5. Distributed / Hybrid Caching Architecture

### Evaluating Cache Topologies for This Stack

| Option | Latency Characteristics | Multi-Instance Consistency | Complexity & Fit for `.env` (`UPSTASH_REDIS_REST_*`) |
|---|---|---|---|
| **1. In-process only (`Map` / `lru-cache`)** | Sub-millisecond (`< 0.1 ms`), zero network I/O | **None** — stale across workers/containers; lost on restart | Good only for single-instance dev or short-TTL L1 |
| **2. Upstash REST only (`@upstash/redis`)** | **15–80+ ms HTTPS RTT per hop** (TLS + HTTP framing to `upstash.io`, per [Upstash REST vs TCP comparison](https://upstash.com/docs/redis/features/restapi) & [TS SDK docs](https://upstash.com/docs/redis/sdks/ts/overview)) | **Full** — shared across all instances & serverless functions | Matches `.env:8-9` (`UPSTASH_REDIS_REST_URL`/`TOKEN`); **warning:** if API & PostgreSQL are co-located (`< 5 ms` DB query) while Upstash is remote, 2 sequential REST calls (version lookup + data lookup) can be **slower** than local PostgreSQL! |
| **3. Upstash TCP (`ioredis` / `redis` over `rediss://`)** | Persistent TLS socket; lower protocol overhead than HTTP REST on long-lived Node servers (`src/server.ts`) | **Full** | Requires `REDIS_URL` (`rediss://...`), not the REST credentials currently in `.env:8-9`; needs socket reconnect/error handling |
| **4. Hybrid L1 (`lru-cache`) + L2 (`@upstash/redis` via `pipeline()`)** | **< 0.1 ms** on L1 hits (`categories`, hot `profile`); **1 HTTPS RTT** on L1 miss via `redis.pipeline()` | **Strong on L2**; bounded eventual consistency (`5–15s` L1 TTL) on multi-instance | **Best fit** for Express (`src/server.ts`) + existing `.env` Upstash REST credentials, and shines when DB is remote (e.g., Neon `us-east-2` ~500 ms/hop noted in `docs/load-test-report.md:69`) |

### Critical Engineering Guardrails

1. **Minimize Upstash REST Round-Trips with `pipeline()`:**
   - Per [`@upstash/redis` pipeline docs](https://upstash.com/docs/redis/sdks/ts/overview), batch version reads and/or invalidations into `redis.pipeline()`.
   - Even better for single-key or versioned reads: if `analytics` uses a 2-step read (`get versions` -> `get data`), that costs 2 HTTP RTTs on a cache hit. Instead, use **per-user version cache in L1 (`5s` TTL)** or store a small **per-user hash (`HGETALL` / single JSON blob)** for `analytics` keyed by `et:v1:ana:{userId}:{year}-{month}` and `DEL` it on mutations (since `month`/`year` is usually just the current month, or `HDEL`/`DEL` known common keys—at most 1 HTTP RTT on read!). For `GET /expenses` (which has variable pagination/filter keys), `et:v1:ver:exp:{userId}` + `pipeline` invalidation is ideal because `DEL` cannot target unknown query hashes without `SCAN`.
2. **Fail-Open Behavior & Bounded Timeouts:**
   - Configure `@upstash/redis` with an explicit timeout using [`signal: () => AbortSignal.timeout(300)`](https://upstash.com/docs/redis/sdks/ts/overview) (e.g., `250–500 ms` max) and wrap every cache `get`/`set`/`incr`/`del` in a `try/catch` that logs a warning and **falls back to PostgreSQL** on Redis errors or timeouts. Cache unavailability must **never** return HTTP `500` or block writes.
   - Guard against `undefined` env vars (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` missing in CI or unit tests, e.g., `.github/workflows/ci.yml`): initialize Redis conditionally so unit/integration tests without Upstash credentials seamlessly run in DB-direct or L1-only mode.
3. **Serialization of Prisma `Decimal` and `Date` (`src/utils/prisma-serializer.ts` & `@upstash/redis`):**
   - `serializePrismaResult` (`src/utils/prisma-serializer.ts:10-37`) converts Prisma `Decimal` (via `.toNumber()`) to JS `number`, while leaving `Date` objects intact (`if (value instanceof Date) return value;`, `lines 22-24`).
   - `@upstash/redis` performs automatic JSON serialization on `set()` and `JSON.parse()` on `get()` by default ([`@upstash/redis` serialization docs](https://upstash.com/docs/redis/sdks/ts/overview)). Therefore:
     - **Pitfall 1 (`Decimal`):** Caching raw Prisma models *before* `serializePrismaResult()` converts `Decimal` into a `string` via `Decimal.toJSON()`, losing `.toNumber()`. Always cache **post-`serializePrismaResult()`** DTOs (plain `number`s) so `getProfile`, `getExpenseByFilter`, `getIncomeController`, and `getMonthlyAnalyticsController` return identical JSON types on cache hit and miss.
     - **Pitfall 2 (`Date`):** `JSON.parse()` deserializes `Date` fields (`Expense.date`, `createdAt`, `updatedAt`, `Income.date`) as ISO `string`s, not `Date` instances. Keep caching at the **DTO / controller-facing boundary** (or document that cached `Expense`/`Income` dates are ISO strings, which `res.json()` outputs identically to `Date` objects).
4. **Stampede / Single-Flight Coalescing (Coalescing Concurrent Misses):**
   - If 30 concurrent workers hit an expired `et:v1:cat:all` or `analytics` key simultaneously, an in-process `Map<string, Promise<T>>` single-flight map coalesces identical in-flight DB fetches into **1 DB query** per process without extra Redis commands.
5. **Memory Bound on L1:**
   - Never use an unbounded `new Map()` for user-scoped L1 caching (risks OOM as user count grows). Use a bounded `lru-cache` (e.g., `max: 500–2,000` entries, `ttl: 10_000–30_000 ms`) or reserve L1 strictly for global `categories` (`1` entry) and a small LRU of recent `user:profile` / version entries.

---

## 6. Distributed Rate Limiting, `trust proxy`, & Auth Edge Cases

### 1. Replacing `express-rate-limit` In-Memory Store
Currently `src/utils/rate.limiter.ts:3-16` defines two limiters using the default `MemoryStore`:
- `globalLimiter`: `15 min`, `max: 100` per IP (`src/app.ts:24`).
- `authReqLimiter`: `15 min`, `max: 5` per IP on `/register` and `/login` (`src/routes/auth.routes.ts:7-8`), with `authReqLimiter.resetKey(req.ip)` called on successful login (`src/controllers/auth.controller.ts:28-30`).

Per [`express-rate-limit` custom store docs](https://express-rate-limit.mintlify.app/reference/configuration) and [Upstash Ratelimit docs](https://upstash.com/docs/redis/sdks/ratelimit-ts/overview), there are two primary distributed options:

| Approach | How It Maps to Current Code | Pros | Caveats |
|---|---|---|---|
| **Option A: `express-rate-limit` + custom Upstash REST `Store` (or `rate-limit-redis` over TCP)** | Keeps `globalLimiter`, `authReqLimiter`, and `authReqLimiter.resetKey(req.ip)` (`src/controllers/auth.controller.ts:29`) intact. Custom REST store implements `increment`, `decrement`, `resetKey` (optional `init`, `get`) | Minimal refactor; supports `passOnStoreError: true` (fail-open if Redis is down, `express-rate-limit >= 7.4.0`); preserves exact `standardHeaders`/`legacyHeaders` contract | Must instantiate **separate store instances** with distinct prefixes (`rl:global:`, `rl:auth:`) to avoid `ERR_ERL_STORE_REUSE` (`express-rate-limit` `unsharedStore` validation) |
| **Option B: `@upstash/ratelimit` (`Ratelimit.slidingWindow` / `fixedWindow`)** | Replaces `express-rate-limit` middleware; uses `ephemeralCache: new Map()` to block already-throttled IPs locally without Redis RTT, and `ratelimit.resetUsedTokens(ip)` on successful login | Native Upstash HTTP/REST SDK (no TCP socket needed); `slidingWindow` prevents fixed-window boundary bursts; `ephemeralCache` protects Redis quota under brute-force/DDoS | `resetUsedTokens` runs `SCAN`/`DEL` under the hood; requires writing custom Express wrapper middleware + explicit `try/catch` fail-open wrapper + setting `RateLimit-*` headers |

**Critical interaction with `src/app.ts:24`:**
`app.use(globalLimiter)` is currently registered **before** `GET /health` (`src/app.ts:34`). Load balancer or Kubernetes health probes hitting `/health` from a single proxy IP will consume `globalLimiter` quota (`100 req / 15 min`) and start receiving `429`! Move `GET /health` (and `/live`) **above** `globalLimiter`, or configure `skip: (req) => req.path === "/health"`.

### 2. Hardening `trust proxy` (`src/app.ts:17`)
- `src/app.ts:17` sets `app.set("trust proxy", 1)`.
- Per [Express behind proxies](https://expressjs.com/en/guide/behind-proxies.html) and [`express-rate-limit` proxy docs](https://express-rate-limit.mintlify.app/guides/troubleshooting-proxy-issues):
  - When `trust proxy` is `1`, Express walks 1 hop back from the right of `X-Forwarded-For`. As demonstrated directly in `scripts/load-test.mjs:168-211` and `docs/load-test-report.md:54`, **any direct client (or proxy that appends rather than overwrites `X-Forwarded-For`) can forge `X-Forwarded-For` to completely bypass both `globalLimiter` and `authReqLimiter`**.
  - **Fix:** Make `trust proxy` environment-driven (e.g., `false` or `loopback` by default in direct/local deployments; `1` or trusted proxy CIDR/subnet such as `"loopback, uniquelocal"` only when deployed behind a reverse proxy like Nginx/Cloudflare/ALB that strips/overwrites client-supplied `X-Forwarded-For`), and optionally key authenticated routes in `globalLimiter` by `req.user?.tokenUserId ?? req.ip` (moving authenticated rate limiting after `protectedRoute` or splitting unauthenticated vs authenticated limiters).

### 3. Auth & User-Existence Caching Edge Cases
1. **Stateless JWT vs DB user existence (`src/middleware/auth.guard.ts:6-24`):**
   - `protectedRoute` verifies the JWT signature and `exp` (`2h`, `src/utils/token.ts:17`) without hitting PostgreSQL.
   - As a result, deleted users or users whose password changed still have valid JWTs until expiry, and individual services compensate inconsistently (`addIncome` queries `prisma.user.findUnique` at `src/services/income.service.ts:13-20`; `createExpense` has `user.findUnique` commented out at `src/services/expense.service.ts:17-24`; `fetchProfile` returns `null` at `src/services/user.service.ts:5-16`).
   - **Recommendation:** Do **not** add a mandatory Redis lookup to `protectedRoute` unless token revocation on `logout` (`src/controllers/auth.controller.ts:44-55`) or immediate account deletion enforcement is required—otherwise every protected request incurs an extra Upstash REST RTT. If revocation *is* added later, store a lightweight `auth:revoked:<jti>` or `auth:minIat:<userId>` key in Redis (checked only when Redis is healthy, or cached briefly in L1) rather than caching full user rows in middleware.
   - Meanwhile, removing the redundant `prisma.user.findUnique` in `addIncome` (handling PostgreSQL FK violation `P2003` -> `404 User not found`, matching `createExpense`) saves 1 DB roundtrip on every `POST /api/v1/income` (`10%` of mixed traffic) with zero cache complexity.
2. **Cookie `secure` flag typo (`src/controllers/auth.controller.ts:17,34,48`):**
   - Auth cookies check `process.env.NODE_ENV === "Production"` (uppercase `P`), whereas `src/app.ts:21` checks `NODE_ENV !== "production"` (lowercase `p`). Worth aligning to `"production"` when hardening auth/proxy behavior.

---

## 7. Concrete Implementation Roadmap & Expected Impact

Tied directly to the Iteration 1 bottlenecks in [docs/load-test-report.md](file:///c:/web_dev_files/Projects/Expense-Tracker-Backend/docs/load-test-report.md#L92-L117):

### Phase 1 — Zero-Risk Quick Wins & Local/Hybrid Foundations (Highest ROI)
1. **Install `@upstash/redis` and `lru-cache`** (and document `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` in `.env.example`), creating a fail-open `src/config/cache.ts` helper with `AbortSignal.timeout(300)` and `serializePrismaResult()`-safe DTO caching.
2. **Tier 1 Global Categories Cache (`category.service.ts`, `analytics.service.ts`, `expense.service.ts`):**
   - Cache `getAllCategories()` in L1 (`30s`) + L2 Upstash (`1h`) with invalidation on `createCategory`, `updateCategory`, `deleteCategory`.
   - Reuse cached categories in `getMonthlyAnalytics` (eliminates 1 DB query/req) and `createExpense` (eliminates `category.findUnique` on `POST /expenses`, reducing writes to 1 DB query).
3. **Read-Transaction Removal + Pool Sizing (`expense.service.ts`, `analytics.service.ts`, `config/lib.ts`):**
   - Replace `prisma.$transaction([...])` around read-only `getExpense` (`src/services/expense.service.ts:82-92`) and `getMonthlyAnalytics` (`src/services/analytics.service.ts:34-48`) with `Promise.all([...])` so read queries don't pin a serializable/transactional connection slot across multiple roundtrips (which caused `500` errors on remote Neon in `docs/load-test-report.md:69`).
   - Explicitly configure `PrismaPg` (`src/config/lib.ts:5-7`) pool parameters (`max`, `connectionTimeoutMillis`, `idleTimeoutMillis`) rather than relying on `pg` defaults (`max: 10`, `connectionTimeoutMillis: 0`).

### Phase 2 — User Profile & Analytics Caching (Breaks DB Saturation Ceiling)
4. **Tier 2 User Profile & Budget Cache (`user.service.ts`, `analytics.service.ts`):**
   - Cache `fetchProfile(userId)` (`et:v1:usr:{userId}:profile`, `TTL = 10m`, L1 `10s` + L2 Upstash); invalidate on `updateUserProfile`.
   - On analytics cache misses, read `monthlyBudget` from the cached profile instead of querying `prisma.user.findUnique` inside `getMonthlyAnalytics`.
5. **Tier 3 Analytics Summary Cache (`analytics.service.ts`):**
   - Cache `getMonthlyAnalytics` DTO keyed by normalized `userId + year + month + category` + version (`et:v1:ver:ana:{userId}`, `et:v1:ver:cat`), `TTL = 15m`.
   - Wire `INCR` invalidations on expense, income, `monthlyBudget`, and category mutations.

### Phase 3 — Selective List Caching & Distributed Rate Limiting
6. **Tier 4 Default Expense List Cache (`expense.service.ts`):**
   - Cap `limit` in `expenseQuerySchema` (`src/schemas/expense.schema.ts:16`), cache normalized paginated `GET /api/v1/expenses` results with `et:v1:ver:exp:{userId}` (`TTL = 120s`), and bump `ver:exp` on `POST`/`PATCH`/`DELETE /expenses`.
7. **Distributed Rate Limiting & Proxy Hardening (`rate.limiter.ts`, `app.ts`, `auth.controller.ts`):**
   - Replace in-memory `express-rate-limit` store with an Upstash-backed store (`@upstash/ratelimit` with `ephemeralCache` + fail-open wrapper, or `express-rate-limit` custom Upstash store with `passOnStoreError: true` and `resetKey`), exempt `/health` from `globalLimiter`, and scope `app.set("trust proxy", ...)` to trusted proxy hops/CIDRs via env config.

### Expected Performance Impact (Relative to Iteration 1 Baseline)

| Bottleneck (`docs/load-test-report.md`) | Iteration 1 Measured | Expected Effect After Phases 1–3 |
|---|---|---|
| `GET /api/v1/analytics/summary` (`c=30`) | **348.10 RPS**, `p95=117.96 ms` (5–6 DB queries/req) | Cache hits drop DB queries from **5–6 -> 0** (L1/L2); eliminates `$transaction` hold time; major `p95` drop especially over remote DB/Neon WAN RTT |
| `POST /api/v1/expenses` (`c=30`) | **375.83 RPS**, `p95=109.02 ms` (2 DB queries + 1 async invalidation) | L1 category validation cuts DB queries from **2 -> 1** (`50%` fewer DB roundtrips per write); async/pipelined Redis `INCR` keeps write critical path fast |
| `GET /api/v1/expenses?page=1&limit=10` (`c=30`) | **479.58 RPS**, `p95=88.97 ms` (2 DB queries in `$transaction`) | Cache hits cut DB queries **2 -> 0**; cache misses via `Promise.all` reduce pool hold duration |
| Mixed workload saturation (`c=30` -> `c=75`) | **415.50 RPS** -> **403.95 RPS**, `p95=295.33 ms` (DB pool `max: 10` saturated) | Shifting `65%` read share off PostgreSQL frees `pg.Pool` slots for the `35%` write share, lifting mixed RPS ceiling and preventing `c=75` `p95` spike |
| `POST /api/v1/auth/login` (`c=5..20`) | **~30 RPS**, `p95=265–983 ms` (`bcrypt` CPU-bound) | **Unchanged** by DB caching (remains CPU-bound on libuv threadpool for `bcrypt`); requires separate worker-pool/concurrency tuning or Argon2/lower cost if higher login RPS is needed |
| Single-IP rate limit enforcement | In-memory only; bypassable via spoofed `X-Forwarded-For` | Consistent across restarts & multiple instances; immune to unauthenticated `X-Forwarded-For` spoofing when `trust proxy` is properly scoped |

---

## 8. Primary References

- **Upstash Redis TypeScript SDK (`@upstash/redis`):** [https://upstash.com/docs/redis/sdks/ts/overview](https://upstash.com/docs/redis/sdks/ts/overview)
- **Upstash Redis REST API vs TCP:** [https://upstash.com/docs/redis/features/restapi](https://upstash.com/docs/redis/features/restapi)
- **Upstash Ratelimit TypeScript SDK (`@upstash/ratelimit`):** [https://upstash.com/docs/redis/sdks/ratelimit-ts/overview](https://upstash.com/docs/redis/sdks/ratelimit-ts/overview)
- **`express-rate-limit` Documentation (Stores, `passOnStoreError`, Proxy Validation):** [https://express-rate-limit.mintlify.app/reference/configuration](https://express-rate-limit.mintlify.app/reference/configuration) and [https://express-rate-limit.mintlify.app/guides/troubleshooting-proxy-issues](https://express-rate-limit.mintlify.app/guides/troubleshooting-proxy-issues)
- **Express Behind Proxies (`trust proxy`):** [https://expressjs.com/en/guide/behind-proxies.html](https://expressjs.com/en/guide/behind-proxies.html)
- **Express `app.settings` (`etag`):** [https://expressjs.com/en/4x/api.html#app.settings.table](https://expressjs.com/en/4x/api.html#app.settings.table)
- **MDN HTTP Caching & `Cache-Control` (`private`, `no-store`, `Vary: Cookie`, `ETag`):** [https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Caching](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Caching) and [https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Cache-Control](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Cache-Control)
- **`node-postgres` (`pg.Pool` defaults & sizing):** [https://node-postgres.com/apis/pool](https://node-postgres.com/apis/pool)
- **Prisma `PrismaPg` Driver Adapter:** [https://www.prisma.io/docs/orm/overview/databases/postgresql](https://www.prisma.io/docs/orm/overview/databases/postgresql)
