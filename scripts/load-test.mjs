#!/usr/bin/env node
/**
 * Load test suite for Expense Tracker API.
 *
 * Usage:
 *   node scripts/load-test.mjs [options]
 *
 * Options:
 *   --base-url <url>      Target base URL (default: http://127.0.0.1:5000)
 *   --duration <sec>      Duration per benchmark phase in seconds (default: 10)
 *   --concurrency <n>     Base concurrency for endpoint benchmarks (default: 30)
 *   --stress <n>          High-concurrency stress level for mixed workload (default: 75)
 *   --users <n>           Number of virtual users to seed (default: 30)
 *   --skip-rate-limit     Skip Phase 1 single-IP rate limiter verification
 *   --json <path>         Write full JSON results to a file
 */

import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

function parseArgs(argv) {
  const opts = {
    baseUrl: process.env.LOAD_TEST_URL || "http://127.0.0.1:5000",
    durationSec: 10,
    concurrency: 30,
    stressConcurrency: 75,
    users: 30,
    skipRateLimit: false,
    jsonOut: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base-url" && argv[i + 1]) opts.baseUrl = argv[++i];
    else if (arg === "--duration" && argv[i + 1]) opts.durationSec = Number(argv[++i]);
    else if (arg === "--concurrency" && argv[i + 1]) opts.concurrency = Number(argv[++i]);
    else if (arg === "--stress" && argv[i + 1]) opts.stressConcurrency = Number(argv[++i]);
    else if (arg === "--users" && argv[i + 1]) opts.users = Number(argv[++i]);
    else if (arg === "--skip-rate-limit") opts.skipRateLimit = true;
    else if (arg === "--json" && argv[i + 1]) opts.jsonOut = argv[++i];
  }
  opts.baseUrl = opts.baseUrl.replace(/\/+$/, "");
  return opts;
}

class IpRotator {
  constructor(prefix = "10.0") {
    this.prefix = prefix;
    this.counter = 0;
  }

  // Rotate IP per call or per bucket to stay under globalLimiter (100 req / 15m / IP)
  nextIp() {
    this.counter += 1;
    const c = this.counter;
    const octet3 = Math.floor(c / 250) % 250 + 1;
    const octet4 = (c % 250) + 1;
    return `${this.prefix}.${octet3}.${octet4}`;
  }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function summarizeLatencies(latencies) {
  if (latencies.length === 0) {
    return { count: 0, min: 0, avg: 0, p50: 0, p90: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...latencies].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(2)),
    avg: Number((sum / sorted.length).toFixed(2)),
    p50: Number(percentile(sorted, 50).toFixed(2)),
    p90: Number(percentile(sorted, 90).toFixed(2)),
    p95: Number(percentile(sorted, 95).toFixed(2)),
    p99: Number(percentile(sorted, 99).toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

function extractAccessToken(res) {
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie")].filter(Boolean);
  for (const raw of setCookies) {
    const match = raw.match(/accessToken=([^;]+)/);
    if (match) return match[1];
  }
  return null;
}

async function timedRequest(url, options = {}, timeoutMs = 15000) {
  const start = performance.now();
  try {
    const res = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Drain body so sockets are cleanly reused
    await res.arrayBuffer();
    const durationMs = performance.now() - start;
    return { ok: res.ok, status: res.status, durationMs, error: null };
  } catch (err) {
    const durationMs = performance.now() - start;
    return {
      ok: false,
      status: 0,
      durationMs,
      error: err?.name === "TimeoutError" ? "TIMEOUT" : err?.code || err?.message || "NETWORK_ERROR",
    };
  }
}

async function runPhase({ name, durationSec, concurrency, timeoutMs = 15000, requestFactory }) {
  const latencies = [];
  const statusCounts = {};
  const errorCounts = {};
  let totalRequests = 0;
  let successRequests = 0;

  const endTime = performance.now() + durationSec * 1000;
  const startedAt = performance.now();

  async function worker(workerId) {
    let iteration = 0;
    while (performance.now() < endTime) {
      const { url, init } = requestFactory(workerId, iteration++);
      const result = await timedRequest(url, init, timeoutMs);
      totalRequests += 1;
      latencies.push(result.durationMs);
      const statusKey = String(result.status);
      statusCounts[statusKey] = (statusCounts[statusKey] || 0) + 1;
      if (result.status >= 200 && result.status < 400) {
        successRequests += 1;
      } else if (result.error) {
        errorCounts[result.error] = (errorCounts[result.error] || 0) + 1;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i)));
  const elapsedSec = (performance.now() - startedAt) / 1000;
  const stats = summarizeLatencies(latencies);
  const rps = Number((totalRequests / elapsedSec).toFixed(2));
  const errorRatePct = Number((((totalRequests - successRequests) / Math.max(1, totalRequests)) * 100).toFixed(2));

  return {
    name,
    concurrency,
    elapsedSec: Number(elapsedSec.toFixed(2)),
    totalRequests,
    successRequests,
    errorRatePct,
    rps,
    statusCounts,
    errorCounts,
    latencyMs: stats,
  };
}

function printPhaseResult(res) {
  console.log(`\n=== ${res.name} ===`);
  console.log(
    `Concurrency: ${res.concurrency} | Duration: ${res.elapsedSec}s | Requests: ${res.totalRequests} | RPS: ${res.rps} | Non-2xx/3xx: ${res.errorRatePct}%`
  );
  console.log(
    `Latency (ms): min=${res.latencyMs.min} avg=${res.latencyMs.avg} p50=${res.latencyMs.p50} p90=${res.latencyMs.p90} p95=${res.latencyMs.p95} p99=${res.latencyMs.p99} max=${res.latencyMs.max}`
  );
  console.log(`Status codes: ${JSON.stringify(res.statusCounts)}`);
  if (Object.keys(res.errorCounts).length > 0) {
    console.log(`Errors: ${JSON.stringify(res.errorCounts)}`);
  }
}

async function verifyRateLimiters(baseUrl) {
  console.log("\n=== Phase 1: Single-IP Rate Limiter Verification ===");

  // 1A. authReqLimiter (max 5 per 15 min per IP; failed login does not reset key)
  const authIp = "198.51.100.10";
  const authStatuses = [];
  for (let i = 0; i < 8; i += 1) {
    const r = await timedRequest(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": authIp,
      },
      body: JSON.stringify({
        emailOrUsername: "nonexistent_ratelimit_user",
        password: "WrongPassword123",
      }),
    });
    authStatuses.push(r.status);
  }
  console.log(`authReqLimiter (8 failed logins from 1 IP): ${JSON.stringify(authStatuses)}`);

  // 1B. globalLimiter (max 100 per 15 min per IP)
  const globalIp = "198.51.100.20";
  const globalStatusCounts = {};
  for (let i = 0; i < 110; i += 1) {
    const r = await timedRequest(`${baseUrl}/health`, {
      headers: { "X-Forwarded-For": globalIp },
    });
    const k = String(r.status);
    globalStatusCounts[k] = (globalStatusCounts[k] || 0) + 1;
  }
  console.log(`globalLimiter (110 GET /health from 1 IP): ${JSON.stringify(globalStatusCounts)}`);

  return {
    authLimiterStatuses: authStatuses,
    globalLimiterStatusCounts: globalStatusCounts,
  };
}

async function seedVirtualUsers(baseUrl, userCount, ipRotator) {
  console.log(`\n=== Phase 2: Seeding ${userCount} Virtual Users & Initial Data ===`);
  const seedStart = performance.now();
  const runId = Date.now();
  const users = [];

  for (let i = 0; i < userCount; i += 1) {
    const email = `loaduser_${runId}_${i}@example.com`;
    const username = `lu_${String(runId).slice(-6)}_${i}`;
    const password = "LoadTestPass123!";
    const ip = ipRotator.nextIp();

    const res = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": ip,
      },
      body: JSON.stringify({
        fullName: `Load Test User ${i}`,
        username,
        email,
        password,
        monthlyBudget: 5000,
        currency: "ETB",
      }),
    });
    const body = await res.json();
    const token = extractAccessToken(res);
    if (!res.ok || !token) {
      throw new Error(`Failed to register seed user ${i}: ${res.status} ${JSON.stringify(body)}`);
    }
    users.push({
      id: body.data.id,
      email,
      username,
      password,
      token,
      expenseIds: [],
      incomeIds: [],
    });
  }

  // Ensure categories exist using first user
  const categoryNames = ["Food", "Transport", "Utilities", "Study", "Entertainment"];
  const categories = [];
  const existingCatRes = await fetch(`${baseUrl}/api/v1/categories`, {
    headers: {
      Cookie: `accessToken=${users[0].token}`,
      "X-Forwarded-For": ipRotator.nextIp(),
    },
  });
  const existingCatJson = await existingCatRes.json();
  const existingMap = new Map((existingCatJson.data || []).map((c) => [c.name, c.id]));

  for (const name of categoryNames) {
    if (existingMap.has(name)) {
      categories.push({ id: existingMap.get(name), name });
      continue;
    }
    const catRes = await fetch(`${baseUrl}/api/v1/categories`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `accessToken=${users[0].token}`,
        "X-Forwarded-For": ipRotator.nextIp(),
      },
      body: JSON.stringify({ name }),
    });
    const catJson = await catRes.json();
    if (!catRes.ok) {
      throw new Error(`Failed to create category ${name}: ${catRes.status} ${JSON.stringify(catJson)}`);
    }
    categories.push({ id: catJson.data.id, name });
  }

  // Seed 5 expenses and 2 incomes per user in parallel batches
  const now = new Date();
  await Promise.all(
    users.map(async (u, idx) => {
      for (let e = 0; e < 5; e += 1) {
        const cat = categories[(idx + e) % categories.length];
        const expRes = await fetch(`${baseUrl}/api/v1/expenses`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: `accessToken=${u.token}`,
            "X-Forwarded-For": ipRotator.nextIp(),
          },
          body: JSON.stringify({
            title: `Seed Exp ${e}`,
            description: "Initial seeded expense",
            amount: 50 + e * 25,
            paymentMethod: e % 2 === 0 ? "Cash" : "CBE",
            date: now.toISOString(),
            categoryId: cat.id,
          }),
        });
        const expJson = await expRes.json();
        if (expRes.ok && expJson.data?.id) {
          u.expenseIds.push(expJson.data.id);
        }
      }

      for (let inc = 0; inc < 2; inc += 1) {
        const incRes = await fetch(`${baseUrl}/api/v1/income`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: `accessToken=${u.token}`,
            "X-Forwarded-For": ipRotator.nextIp(),
          },
          body: JSON.stringify({
            source: inc === 0 ? "Allowance" : "Freelance",
            description: "Initial seeded income",
            amount: 1500 + inc * 500,
            date: now.toISOString(),
            userId: u.id,
          }),
        });
        const incJson = await incRes.json();
        if (incRes.ok && incJson.data?.id) {
          u.incomeIds.push(incJson.data.id);
        }
      }
    })
  );

  const seedSec = ((performance.now() - seedStart) / 1000).toFixed(2);
  console.log(`Seeded ${users.length} users, ${categories.length} categories, ${users.length * 5} expenses, ${users.length * 2} incomes in ${seedSec}s.`);
  return { users, categories };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  console.log(`Target: ${opts.baseUrl}`);
  console.log(`Config: duration=${opts.durationSec}s, concurrency=${opts.concurrency}, stress=${opts.stressConcurrency}, users=${opts.users}`);

  // Pre-flight check
  const health = await timedRequest(`${opts.baseUrl}/health`, {
    headers: { "X-Forwarded-For": "10.99.0.1" },
  });
  if (!health.ok) {
    console.error(`Server pre-flight /health check failed: status=${health.status} error=${health.error}`);
    process.exit(1);
  }

  const report = {
    target: opts.baseUrl,
    timestamp: new Date().toISOString(),
    config: opts,
    rateLimitVerification: null,
    phases: [],
  };

  if (!opts.skipRateLimit) {
    report.rateLimitVerification = await verifyRateLimiters(opts.baseUrl);
  }

  const ipRotator = new IpRotator("10.10");
  const { users, categories } = await seedVirtualUsers(opts.baseUrl, opts.users, ipRotator);
  const now = new Date();
  const month = now.getMonth() + 1;
  const year = now.getFullYear();

  // Phase 3A: Baseline GET /health (no DB, no JWT)
  const healthPhase = await runPhase({
    name: "Baseline: GET /health (Express + middleware only)",
    durationSec: opts.durationSec,
    concurrency: opts.concurrency,
    requestFactory: () => ({
      url: `${opts.baseUrl}/health`,
      init: {
        headers: { "X-Forwarded-For": ipRotator.nextIp() },
      },
    }),
  });
  printPhaseResult(healthPhase);
  report.phases.push(healthPhase);

  // Phase 3B: GET /api/v1/expenses (JWT + Prisma $transaction findMany + count)
  const getExpensesPhase = await runPhase({
    name: "Read Endpoint: GET /api/v1/expenses?page=1&limit=10",
    durationSec: opts.durationSec,
    concurrency: opts.concurrency,
    requestFactory: (workerId, iter) => {
      const u = users[(workerId + iter) % users.length];
      return {
        url: `${opts.baseUrl}/api/v1/expenses?page=1&limit=10`,
        init: {
          headers: {
            Cookie: `accessToken=${u.token}`,
            "X-Forwarded-For": ipRotator.nextIp(),
          },
        },
      };
    },
  });
  printPhaseResult(getExpensesPhase);
  report.phases.push(getExpensesPhase);

  // Phase 3C: POST /api/v1/expenses (JWT + Zod + 3 sequential DB queries)
  const postExpensesPhase = await runPhase({
    name: "Write Endpoint: POST /api/v1/expenses",
    durationSec: opts.durationSec,
    concurrency: opts.concurrency,
    requestFactory: (workerId, iter) => {
      const u = users[(workerId + iter) % users.length];
      const cat = categories[(workerId + iter) % categories.length];
      return {
        url: `${opts.baseUrl}/api/v1/expenses`,
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: `accessToken=${u.token}`,
            "X-Forwarded-For": ipRotator.nextIp(),
          },
          body: JSON.stringify({
            title: `LT_${workerId}_${iter % 1000}`,
            description: "Load test expense write",
            amount: 42.5,
            paymentMethod: "CBE",
            date: now.toISOString(),
            categoryId: cat.id,
          }),
        },
      };
    },
  });
  printPhaseResult(postExpensesPhase);
  report.phases.push(postExpensesPhase);

  // Phase 3D: GET /api/v1/analytics/summary (JWT + 6 DB queries)
  const analyticsPhase = await runPhase({
    name: "Analytics Endpoint: GET /api/v1/analytics/summary",
    durationSec: opts.durationSec,
    concurrency: opts.concurrency,
    requestFactory: (workerId, iter) => {
      const u = users[(workerId + iter) % users.length];
      return {
        url: `${opts.baseUrl}/api/v1/analytics/summary?month=${month}&year=${year}`,
        init: {
          headers: {
            Cookie: `accessToken=${u.token}`,
            "X-Forwarded-For": ipRotator.nextIp(),
          },
        },
      };
    },
  });
  printPhaseResult(analyticsPhase);
  report.phases.push(analyticsPhase);

  function buildMixedRequest(workerId, iter) {
    const u = users[(workerId + iter) % users.length];
    const cat = categories[(workerId + iter) % categories.length];
    const ip = ipRotator.nextIp();
    const roll = iter % 20; // 5% buckets

    if (roll < 7) {
      // 35% GET expenses
      return {
        url: `${opts.baseUrl}/api/v1/expenses?page=1&limit=10`,
        init: {
          headers: { Cookie: `accessToken=${u.token}`, "X-Forwarded-For": ip },
        },
      };
    }
    if (roll < 11) {
      // 20% POST expenses
      return {
        url: `${opts.baseUrl}/api/v1/expenses`,
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: `accessToken=${u.token}`,
            "X-Forwarded-For": ip,
          },
          body: JSON.stringify({
            title: `Mix_${workerId}_${iter % 999}`,
            description: "Mixed load expense",
            amount: 19.99,
            paymentMethod: "Cash",
            date: now.toISOString(),
            categoryId: cat.id,
          }),
        },
      };
    }
    if (roll < 14) {
      // 15% GET analytics
      return {
        url: `${opts.baseUrl}/api/v1/analytics/summary?month=${month}&year=${year}`,
        init: {
          headers: { Cookie: `accessToken=${u.token}`, "X-Forwarded-For": ip },
        },
      };
    }
    if (roll < 16) {
      // 10% GET income
      return {
        url: `${opts.baseUrl}/api/v1/income`,
        init: {
          headers: { Cookie: `accessToken=${u.token}`, "X-Forwarded-For": ip },
        },
      };
    }
    if (roll < 18) {
      // 10% POST income
      return {
        url: `${opts.baseUrl}/api/v1/income`,
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: `accessToken=${u.token}`,
            "X-Forwarded-For": ip,
          },
          body: JSON.stringify({
            source: "PartTime",
            description: "Mixed load income",
            amount: 250,
            date: now.toISOString(),
            userId: u.id,
          }),
        },
      };
    }
    if (roll === 18 && u.expenseIds.length > 0) {
      // 5% PATCH expense
      const expId = u.expenseIds[iter % u.expenseIds.length];
      return {
        url: `${opts.baseUrl}/api/v1/expenses/${expId}`,
        init: {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Cookie: `accessToken=${u.token}`,
            "X-Forwarded-For": ip,
          },
          body: JSON.stringify({ amount: 99.5 }),
        },
      };
    }
    // 5% GET /users/me
    return {
      url: `${opts.baseUrl}/api/v1/users/me`,
      init: {
        headers: { Cookie: `accessToken=${u.token}`, "X-Forwarded-For": ip },
      },
    };
  }

  // Phase 3F: Realistic Mixed Workload (Standard Concurrency)
  const mixedNormal = await runPhase({
    name: `Mixed Workload (Concurrency ${opts.concurrency})`,
    durationSec: opts.durationSec,
    concurrency: opts.concurrency,
    requestFactory: buildMixedRequest,
  });
  printPhaseResult(mixedNormal);
  report.phases.push(mixedNormal);

  // Phase 3G: Realistic Mixed Workload (Stress Concurrency)
  const mixedStress = await runPhase({
    name: `Mixed Workload Stress (Concurrency ${opts.stressConcurrency})`,
    durationSec: opts.durationSec,
    concurrency: opts.stressConcurrency,
    requestFactory: buildMixedRequest,
  });
  printPhaseResult(mixedStress);
  report.phases.push(mixedStress);

  // Phase 3H: Auth Login at Concurrency 5 (measure real bcrypt salt=12 throughput without timeout)
  const loginLowPhase = await runPhase({
    name: "Auth CPU Benchmark: POST /api/v1/auth/login (Concurrency 5, bcrypt salt=12)",
    durationSec: opts.durationSec,
    concurrency: 5,
    timeoutMs: 30000,
    requestFactory: (workerId, iter) => {
      const u = users[(workerId + iter) % users.length];
      return {
        url: `${opts.baseUrl}/api/v1/auth/login`,
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-For": ipRotator.nextIp(),
          },
          body: JSON.stringify({
            emailOrUsername: u.email,
            password: u.password,
          }),
        },
      };
    },
  });
  printPhaseResult(loginLowPhase);
  report.phases.push(loginLowPhase);

  // Phase 3I: Auth Login Stress at Concurrency 20 (30s timeout to observe event-loop saturation)
  const loginStressPhase = await runPhase({
    name: "Auth CPU Stress: POST /api/v1/auth/login (Concurrency 20, 30s timeout)",
    durationSec: opts.durationSec,
    concurrency: 20,
    timeoutMs: 30000,
    requestFactory: (workerId, iter) => {
      const u = users[(workerId + iter) % users.length];
      return {
        url: `${opts.baseUrl}/api/v1/auth/login`,
        init: {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-For": ipRotator.nextIp(),
          },
          body: JSON.stringify({
            emailOrUsername: u.email,
            password: u.password,
          }),
        },
      };
    },
  });
  printPhaseResult(loginStressPhase);
  report.phases.push(loginStressPhase);

  if (opts.jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(opts.jsonOut)), { recursive: true });
    fs.writeFileSync(opts.jsonOut, JSON.stringify(report, null, 2));
    console.log(`\nSaved JSON report to ${opts.jsonOut}`);
  }
}

main().catch((err) => {
  console.error("Load test failed:", err);
  process.exit(1);
});
