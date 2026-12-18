import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PermanentError } from "../src/ingest/errors.ts";
import { fetchWebPage, type FetchOptions } from "../src/ingest/web-fetch.ts";

let server: http.Server, base: string, port: number;
const hits: string[] = [];
const BIG = Buffer.alloc(2 * 1024 * 1024, 0x61);

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    hits.push(url);
    const html = (body: string, status = 200, type = "text/html; charset=utf-8", extra: Record<string, string> = {}) => { res.writeHead(status, { "content-type": type, ...extra }); res.end(body); };
    if (url === "/ok") return html("<html><body><p>Hello customer</p></body></html>");
    if (url === "/plain") return html("just text", 200, "text/plain");
    if (url === "/redir1") return html("", 302, "text/html", { location: "/ok" });
    const chain = /^\/chain\/(\d+)$/.exec(url);
    if (chain) return html("", 302, "text/html", { location: Number(chain[1]) <= 1 ? "/ok" : `/chain/${Number(chain[1]) - 1}` });
    if (url === "/loop") return html("", 302, "text/html", { location: "/loop" });
    if (url === "/to-metadata") return html("", 302, "text/html", { location: "http://169.254.169.254/latest/meta-data/" });
    if (url === "/to-loopback-literal") return html("", 302, "text/html", { location: "http://127.0.0.1/admin" });
    if (url === "/to-file") return html("", 302, "text/html", { location: "file:///etc/passwd" });
    if (url === "/to-credentials") return html("", 302, "text/html", { location: "http://user:pw@example.org/" });
    if (url === "/to-odd-port") return html("", 302, "text/html", { location: "http://example.org:22/" });
    if (url === "/image") return html("GIF89a", 200, "image/gif");
    if (url === "/pdf") return html("%PDF-", 200, "application/pdf");
    if (url === "/missing") return html("nope", 404);
    if (url === "/forbidden") return html("nope", 403);
    if (url === "/broken") return html("oops", 500);
    if (url === "/huge") { res.writeHead(200, { "content-type": "text/html" }); const t = setInterval(() => { if (!res.write(BIG)) return; }, 1); res.on("close", () => clearInterval(t)); return; } // never ends
    if (url === "/gzip-bomb") { const z = gzipSync(Buffer.alloc(50 * 1024 * 1024, 0x61), { level: 9 }); res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" }); return res.end(z); }
    if (url === "/gzip-ok") { res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" }); return res.end(gzipSync("<p>zipped hello</p>")); }
    if (url === "/slow") { res.writeHead(200, { "content-type": "text/html" }); res.write("<p>start"); return; } // never finishes
    if (url === "/slow-headers") return; // never answers
    if (url === "/big-declared") { res.writeHead(200, { "content-type": "text/html", "content-length": String(50 * 1024 * 1024) }); return res.end("x"); }
    return html("not routed", 404);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
  base = `http://site.test:${port}`;
  local = { testOnly: { allowPrivateAddresses: true, allowPort: port, resolve: async () => [{ address: "127.0.0.1", family: 4 }] } };
});
afterAll(() => { server.closeAllConnections(); server.close(); });

/** Test-only wiring: the name site.test "resolves" to this machine and loopback is allowed, which production never does. */
let local: FetchOptions = {};
const refused = (p: Promise<unknown>, re: RegExp) => expect(p).rejects.toSatisfy((e: unknown) => e instanceof PermanentError && re.test(e.message));

describe("fetching a page (against a real local server)", () => {
  it("returns the bytes, content type and final address", async () => {
    const r = await fetchWebPage(`${base}/ok`, local);
    expect(r.bytes.toString()).toContain("Hello customer");
    expect(r.contentType).toMatch(/text\/html/);
    expect(r.finalUrl).toBe(`${base}/ok`);
  });
  it("accepts plain text, follows a redirect, and decodes a gzip body the server sends anyway", async () => {
    expect((await fetchWebPage(`${base}/plain`, local)).bytes.toString()).toBe("just text");
    expect((await fetchWebPage(`${base}/redir1`, local)).finalUrl).toBe(`${base}/ok`);
    expect((await fetchWebPage(`${base}/gzip-ok`, local)).bytes.toString()).toBe("<p>zipped hello</p>");
  });
  it("sends no cookies, credentials or identifying headers", async () => {
    let seen: http.IncomingHttpHeaders = {};
    const s2 = http.createServer((req, res) => { seen = req.headers; res.writeHead(200, { "content-type": "text/html" }); res.end("<p>x</p>"); });
    await new Promise<void>((r) => s2.listen(0, "127.0.0.1", r));
    const p2 = (s2.address() as AddressInfo).port;
    try { await fetchWebPage(`http://site.test:${p2}/`, { testOnly: { ...local.testOnly, allowPort: p2 } }); } finally { s2.close(); }
    expect(Object.keys(seen).sort()).toEqual(["accept", "accept-encoding", "accept-language", "connection", "host", "user-agent"]);
    expect(seen["user-agent"]).toMatch(/^SupportFlowBot/);
  });
  it("explains HTTP errors in plain words", async () => {
    await refused(fetchWebPage(`${base}/missing`, local), /not found/);
    await refused(fetchWebPage(`${base}/forbidden`, local), /refused access/);
    await refused(fetchWebPage(`${base}/broken`, local), /reported an error/);
  });
  it("refuses files and media (only HTML and text are pages)", async () => {
    await refused(fetchWebPage(`${base}/image`, local), /not a web page/);
    await refused(fetchWebPage(`${base}/pdf`, local), /not a web page/);
  });
});

describe("limits", () => {
  it("stops a body that never ends at the size limit (and closes the connection)", async () => {
    await refused(fetchWebPage(`${base}/huge`, { ...local, maxBytes: 3 * 1024 * 1024 }), /larger than/);
  });
  it("refuses a page that declares itself too large without downloading it", async () => {
    await refused(fetchWebPage(`${base}/big-declared`, { ...local, maxBytes: 1024 * 1024 }), /larger than/);
  });
  it("refuses a gzip bomb (small on the wire, enormous when decoded)", async () => {
    await refused(fetchWebPage(`${base}/gzip-bomb`, { ...local, maxBytes: 5 * 1024 * 1024 }), /larger than/);
  });
  it("gives up on a server that never finishes or never answers", async () => {
    const t0 = Date.now();
    await refused(fetchWebPage(`${base}/slow`, { ...local, deadlineMs: 400 }), /too long/);
    await refused(fetchWebPage(`${base}/slow-headers`, { ...local, deadlineMs: 400 }), /too long/);
    expect(Date.now() - t0).toBeLessThan(3000);
  });
  it("follows at most 3 redirects, so a redirect loop ends", async () => {
    await refused(fetchWebPage(`${base}/loop`, local), /too many times/);
  });
  it("the limit is exactly 3: three redirects work, a fourth is refused, and no extra request is made", async () => {
    expect((await fetchWebPage(`${base}/chain/3`, local)).finalUrl).toBe(`${base}/ok`); // /chain/3 → /chain/2 → /chain/1 → /ok
    const before = hits.length;
    await refused(fetchWebPage(`${base}/chain/4`, local), /too many times/);
    expect(hits.length - before).toBe(4); // the original request plus 3 redirects, and then it stops
  });
});

describe("redirects go through the same policy as the first address", () => {
  it.each([
    ["the cloud metadata address", "/to-metadata", /private or internal/],
    ["a loopback address", "/to-loopback-literal", /private or internal/],
    ["a file:// address", "/to-file", /Only http/],
    ["an address with a password", "/to-credentials", /user name and password/],
    ["a non-web port", "/to-odd-port", /standard web ports/],
  ])("a redirect to %s is refused", async (_n, route, re) => {
    // the test hook exempts only the test server's own port; the redirect TARGETS must still fail the full policy
    const before = hits.length;
    await refused(fetchWebPage(`${base}${route}`, local), re);
    expect(hits.length).toBe(before + 1); // only the first request was made
  });
});

describe("production policy (no test hooks)", () => {
  it.each([
    "http://localhost/", "http://127.0.0.1/", "http://127.1/", "http://2130706433/", "http://0x7f.0.0.1/", "http://0177.0.0.1/", "http://[::1]/", "http://[::ffff:127.0.0.1]/",
    "http://10.0.0.5/", "http://192.168.1.1/", "http://172.16.0.1/", "http://169.254.169.254/latest/meta-data/", "http://[fd00::1]/", "http://[fe80::1]/",
    "http://100.64.0.1/", "http://0.0.0.0/", "http://intranet/", "http://printer.local/", "http://db.internal/", "http://metadata.google.internal/",
    "http://user:pass@example.org/", "https://example.org:8443/", "http://example.org:22/", "ftp://example.org/", "file:///etc/passwd", "gopher://example.org/", "javascript:alert(1)", "not a url",
  ])("%s is refused before any connection is made", async (address) => {
    await expect(fetchWebPage(address)).rejects.toBeInstanceOf(PermanentError);
  });

  it("a name that resolves to a private address is refused at connection time", async () => {
    const before = hits.length;
    await refused(fetchWebPage(`http://rebind.example.org/`, { testOnly: { resolve: async () => [{ address: "127.0.0.1", family: 4 }] } }), /private or internal/);
    await refused(fetchWebPage(`http://rebind.example.org/`, { testOnly: { resolve: async () => [{ address: "169.254.169.254", family: 4 }] } }), /private or internal/);
    expect(hits.length).toBe(before);
  });
  it("one private answer among public ones refuses the whole name", async () => {
    await refused(fetchWebPage(`http://mixed.example.org/`, { testOnly: { resolve: async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.7", family: 4 }] } }), /private or internal/);
  });
  it("a PUBLIC address is not refused by the policy (it only fails here, if at all, because the network is not part of this test)", async () => {
    for (const address of ["93.184.216.34", "8.8.8.8", "2606:4700:4700::1111"]) {
      const err = await fetchWebPage(`http://public.example.org/`, { deadlineMs: 600, testOnly: { resolve: async () => [{ address, family: address.includes(":") ? 6 : 4 }] } }).then(() => null, (e: unknown) => e);
      if (err) expect((err as Error).message, address).not.toMatch(/private or internal|standard web ports/);
    }
  });
  it("a name that does not exist gets a plain message", async () => {
    await refused(fetchWebPage(`http://no-such-host.example.invalid/`), /could not be found/);
  });
});
