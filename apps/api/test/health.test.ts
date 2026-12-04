import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { healthResponseSchema } from "@supportflow/shared";
import { Client, startTestApp, type TestApp } from "./helpers.ts";

describe("health endpoints", () => {
  let app: TestApp, broken: TestApp;
  beforeAll(async () => {
    app = await startTestApp();
    broken = await startTestApp({ health: { checkDatabase: async () => { throw new Error("connection refused"); }, checkRedis: async () => "PONG" } });
  });
  afterAll(async () => { await app.close(); await broken.close(); });

  it("200 and a contract-valid body with real Postgres + Redis", async () => {
    const res = await new Client(app.baseUrl).get("/health");
    expect(res.status).toBe(200);
    expect(healthResponseSchema.parse(res.body).status).toBe("ok");
  });

  it("503 'degraded' (not a crash) when the database is down; liveness unaffected", async () => {
    const c = new Client(broken.baseUrl);
    const res = await c.get("/health");
    expect(res.status).toBe(503);
    expect(healthResponseSchema.parse(res.body).dependencies.database?.ok).toBe(false);
    expect((await c.get("/health/live")).status).toBe(200);
  });

  it("structured 404 and security headers", async () => {
    const res = await new Client(app.baseUrl).get("/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
    expect(res.headers.get("x-powered-by")).toBeNull();
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });
});
