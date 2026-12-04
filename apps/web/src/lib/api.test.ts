import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, apiUpload, errorMessage } from "./api";

const respond = (status: number, body?: unknown) => vi.fn(async () => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
afterEach(() => vi.unstubAllGlobals());

describe("api()", () => {
  it("calls the same-origin /api path with credentials and JSON, and parses the answer", async () => {
    const f = respond(200, { hello: "world" });
    vi.stubGlobal("fetch", f);
    expect(await api("/things", { method: "POST", body: { a: 1 } })).toEqual({ hello: "world" });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/things");
    expect(init).toMatchObject({ method: "POST", credentials: "same-origin", body: '{"a":1}', headers: { "content-type": "application/json" } });
  });
  it("returns undefined for 204 No Content", async () => {
    vi.stubGlobal("fetch", respond(204));
    expect(await api("/x", { method: "POST", body: {} })).toBeUndefined();
  });
  it("turns an error response into an ApiError carrying status, code, message and field details", async () => {
    vi.stubGlobal("fetch", respond(400, { error: { code: "BAD_REQUEST", message: "Invalid request", details: [{ field: "email", message: "Invalid email" }] } }));
    const err = (await api("/x").catch((e) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect([err.status, err.code, err.details]).toEqual([400, "BAD_REQUEST", [{ field: "email", message: "Invalid email" }]]);
  });
  it("survives a non-JSON error body (e.g. a proxy error page)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>Bad gateway</html>", { status: 502 })));
    const err = (await api("/x").catch((e) => e)) as ApiError;
    expect([err.status, err.code, err.message]).toEqual([502, "ERROR", "Something went wrong"]);
  });
  it("apiUpload sends multipart WITHOUT a content-type header (the browser must add the boundary itself)", async () => {
    const f = respond(202, { id: "1" });
    vi.stubGlobal("fetch", f);
    await apiUpload("/knowledge/documents", new FormData());
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.headers).toBeUndefined();
    expect(init.body).toBeInstanceOf(FormData);
  });
});

describe("errorMessage()", () => {
  it("is friendly for rate limits, specific for validation, and generic for network failures", () => {
    expect(errorMessage(new ApiError(429, "RATE_LIMITED", "x"))).toMatch(/Too many attempts/);
    expect(errorMessage(new ApiError(400, "BAD_REQUEST", "Invalid request", [{ field: "password", message: "too short" }, { field: "email", message: "invalid" }]))).toBe("password: too short. email: invalid");
    expect(errorMessage(new ApiError(404, "NOT_FOUND", "Ticket not found"))).toBe("Ticket not found");
    expect(errorMessage(new TypeError("Failed to fetch"))).toMatch(/Could not reach the server/);
  });
  it("never shows raw exception text from unknown errors", () => {
    expect(errorMessage(new Error("ECONNREFUSED 10.0.0.5:5432 secret"))).not.toMatch(/ECONNREFUSED|10\.0\.0\.5|secret/);
  });
});
