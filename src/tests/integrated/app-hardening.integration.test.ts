import request from "supertest";
import { describe, expect, test } from "vitest";
import app, { resolveTrustProxy } from "../../app";
import { generateToken } from "../../utils/token";

describe("App Hardening & Headers Integration", () => {
  test("resolveTrustProxy defaults to false and parses numeric/subnet settings safely", () => {
    expect(resolveTrustProxy(undefined)).toBe(false);
    expect(resolveTrustProxy("false")).toBe(false);
    expect(resolveTrustProxy("true")).toBe(false);
    expect(resolveTrustProxy("1")).toBe(1);
    expect(resolveTrustProxy("loopback")).toBe("loopback");
  });

  test("GET /health is exempt from globalLimiter even after 100+ requests from one IP", async () => {
    const ip = "203.0.113.55";
    for (let i = 0; i < 105; i += 1) {
      const res = await request(app)
        .get("/health")
        .set("X-Forwarded-For", ip);
      expect(res.status).not.toBe(429);
    }
  });

  test("authenticated API routes return Cache-Control: private, no-store", async () => {
    const token = await generateToken("user-header-test", "hdr@example.com");
    const res = await request(app)
      .get("/api/v1/categories")
      .set("Cookie", `accessToken=${token}`);

    expect(res.headers["cache-control"]).toBe("private, no-store");
  });
});
