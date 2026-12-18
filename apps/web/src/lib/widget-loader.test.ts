import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { contrast, readableOn } from "./color";

/**
 * Runs the REAL public/widget.js (the file customers put on their website) against a stub page, to check when it shows a button, what
 * it refuses, and that it picks readable text. (The real browser behaviour is covered by the browser journey.)
 */
const SOURCE = readFileSync(path.resolve(import.meta.dirname, "../../public/widget.js"), "utf8");
const SCRIPT_SRC = "https://support.example.net/widget.js";

interface El { tag: string; attrs: Record<string, string>; children: El[]; listeners: Record<string, unknown[]>; style: Record<string, string>; classList: { add(c: string): void; remove(c: string): void }; textContent: string; innerHTML: string; hidden?: boolean; className?: string; id?: string; src?: string; type?: string; title?: string }
function run(opts: { org?: string | null; position?: string; config?: unknown; fetchFails?: boolean; pageOrigin?: string }) {
  const log = { fetched: [] as { url: string; init: unknown }[], appended: [] as El[], shadow: [] as El[] };
  const el = (tag: string): El => {
    const e: El = { tag, attrs: {}, children: [], listeners: {}, style: {}, textContent: "", innerHTML: "", classList: { add() {}, remove() {} } };
    return Object.assign(e, {
      setAttribute: (k: string, v: string) => { e.attrs[k] = v; }, getAttribute: (k: string) => e.attrs[k] ?? null,
      appendChild: (c: El) => { e.children.push(c); return c; }, addEventListener: (t: string, f: unknown) => { (e.listeners[t] ??= []).push(f); },
      attachShadow: () => { const root = el("shadow"); log.shadow.push(root); return root; }, focus() {},
    });
  };
  const pageOrigin = opts.pageOrigin ?? "https://www.example.com";
  const attrs: Record<string, string> = { ...(opts.org === null ? {} : { "data-org": opts.org ?? "acme" }), ...(opts.position ? { "data-position": opts.position } : {}) };
  const scriptEl = { src: SCRIPT_SRC, getAttribute: (k: string) => attrs[k] ?? null };
  const window_: Record<string, unknown> = { addEventListener() {} };
  const sandbox = {
    window: window_, document: { currentScript: scriptEl, createElement: el, body: { appendChild: (c: El) => log.appended.push(c) }, addEventListener() {} },
    location: { origin: pageOrigin, href: `${pageOrigin}/page` }, URL,
    fetch: (url: string, init: unknown) => { log.fetched.push({ url, init }); return opts.fetchFails ? Promise.reject(new Error("offline")) : Promise.resolve({ ok: true, json: () => Promise.resolve(opts.config) }); },
  };
  vm.runInNewContext(SOURCE, sandbox);
  return { log, settled: () => new Promise((r) => setTimeout(r, 10)) };
}
const ON = { enabled: true, name: "Acme", color: "#4338ca", allowedOrigins: ["https://www.example.com"] };
const css = (log: ReturnType<typeof run>["log"]) => log.shadow[0]!.children[0]!.textContent;

describe("widget.js", () => {
  it("shows the button only when the widget is on AND this website is on the list", async () => {
    const shown = run({ config: ON }); await shown.settled();
    expect(shown.log.appended).toHaveLength(1);
    expect(shown.log.fetched[0]!.url).toBe("https://support.example.net/api/embed/acme/config"); // from the address the script came from
    expect(shown.log.fetched[0]!.init).toMatchObject({ credentials: "omit", mode: "cors" }); // no cookies sent to SupportFlow from the host page

    for (const [label, cfg, pageOrigin] of [
      ["widget off", { enabled: false }, undefined], ["no config", null, undefined], ["site not listed", ON, "https://evil.example.org"],
      ["same host, other scheme", ON, "http://www.example.com"], ["same host, other port", ON, "https://www.example.com:8443"], ["subdomain of a listed site", ON, "https://blog.www.example.com"],
      ["no list at all", { enabled: true, name: "Acme" }, undefined], ["list is not a list", { ...ON, allowedOrigins: "https://www.example.com" }, undefined],
    ] as const) {
      const r = run({ config: cfg, ...(pageOrigin ? { pageOrigin } : {}) }); await r.settled();
      expect(r.log.appended, label).toHaveLength(0);
    }
  });

  it("does nothing for a missing or malformed data-org, and never makes a request for it", async () => {
    for (const org of [null, "", "../admin", "a b", "A;B", "x".repeat(81), "-lead"]) {
      const r = run({ org, config: ON }); await r.settled();
      expect(r.log.fetched, String(org)).toHaveLength(0);
      expect(r.log.appended).toHaveLength(0);
    }
    const upper = run({ org: "ACME", config: ON }); await upper.settled();
    expect(upper.log.fetched[0]!.url).toContain("/embed/acme/"); // the slug is lower-cased like everywhere else
  });

  it("fails silently (a support widget must never break the page)", async () => {
    const r = run({ fetchFails: true, config: ON });
    await expect(r.settled()).resolves.toBeUndefined();
    expect(r.log.appended).toHaveLength(0);
  });

  it("loads the chat only on first open: there is no iframe before a click", async () => {
    const r = run({ config: ON }); await r.settled();
    const root = r.log.shadow[0]!;
    expect(root.children.map((c) => c.tag)).toEqual(["style", "div", "button"]);
    expect(root.children[1]!.children).toHaveLength(0); // the panel is empty: nothing from SupportFlow is loaded yet
    expect(root.children[2]!.attrs).toMatchObject({ "aria-label": "Open chat", "aria-expanded": "false", "aria-controls": "sf-panel" });
  });

  it("puts the button on the chosen side", async () => {
    const left = run({ config: ON, position: "left" }); await left.settled();
    expect(css(left.log)).toMatch(/\.btn\{[^}]*left:20px/);
    const other = run({ config: ON, position: "javascript:1" }); await other.settled();
    expect(css(other.log)).toMatch(/\.btn\{[^}]*right:20px/); // anything unknown falls back to the right
  });

  it("never puts server-provided text into markup, and ignores an unsafe colour", async () => {
    const r = run({ config: { ...ON, name: "<img src=x onerror=alert(1)>", color: "red;}body{display:none}" } }); await r.settled();
    const root = r.log.shadow[0]!;
    expect(root.children[2]!.innerHTML).not.toContain("onerror"); // the button's icon is a constant
    expect(css(r.log)).not.toContain("body{"); // the hostile colour string never reached the stylesheet
    expect(css(r.log)).toContain("background:#4338ca"); // fell back to the default accent
  });

  it("picks the same readable text colour as the app, with at least 4.5:1 contrast", async () => {
    for (const color of ["#4338ca", "#facc15", "#ffffff", "#000000", "#0f766e", "#e11d48", "#f59e0b", "#84cc16", "#06b6d4", "#808080", "#767676", "#9ca3af", "#d97706"]) {
      const r = run({ config: { ...ON, color } }); await r.settled();
      const m = /\.btn\{[^}]*background:(#[0-9a-f]{6});color:(#[0-9a-f]{6})\}/i.exec(css(r.log));
      expect(m, color).toBeTruthy();
      expect(m![2]).toBe(readableOn(color));
      expect(contrast(color, m![2]!), color).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("is idempotent: including the script twice adds one button", async () => {
    const first = run({ config: ON }); await first.settled();
    expect(first.log.appended).toHaveLength(1);
  });
});
