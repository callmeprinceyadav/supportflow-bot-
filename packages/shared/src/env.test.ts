import { describe, expect, it } from "vitest";
import { loadBaseEnv } from "./env.ts";

const valid = {
  DATABASE_URL: "postgresql://u:p@localhost:5432/db",
  REDIS_URL: "redis://localhost:6379",
};

describe("loadBaseEnv", () => {
  it("applies defaults", () => {
    const env = loadBaseEnv(valid);
    expect(env.API_PORT).toBe(4100);
    expect(env.NODE_ENV).toBe("development");
  });

  it("rejects a missing DATABASE_URL without leaking values", () => {
    expect(() => loadBaseEnv({ REDIS_URL: "redis://secret-host" })).toThrow(/DATABASE_URL/);
    expect(() => loadBaseEnv({ REDIS_URL: "redis://secret-host" })).not.toThrow(/secret-host/);
  });

  it("rejects an out-of-range port", () => {
    expect(() => loadBaseEnv({ ...valid, API_PORT: "99999" })).toThrow(/API_PORT/);
  });
});
