import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import zlib from "node:zlib";
import { checkWebUrl, isPublicAddress, UnsafeUrlError } from "@supportflow/integrations";
import { MAX_WEB_BYTES } from "@supportflow/shared";
import { PermanentError } from "./errors.ts";

export interface FetchedPage { bytes: Buffer; contentType: string; finalUrl: string }

export interface FetchOptions {
  maxBytes?: number;
  /** Whole-request limit across redirects. */
  deadlineMs?: number;
  maxRedirects?: number;
  /**
   * TESTS ONLY. Production never passes this: it lets a test aim the fetcher at a server on this machine
   * (a real HTTP server on 127.0.0.1) and replace DNS. Without it, loopback, private and metadata addresses are refused.
   */
  testOnly?: { allowPrivateAddresses?: boolean; /** the ONE non-standard port the test server listens on */ allowPort?: number; resolve?: (host: string) => Promise<{ address: string; family: number }[]> };
}

const NOT_PUBLIC = "That address points to a private or internal network, so it cannot be added.";
const TYPES = /^(text\/html|application\/xhtml\+xml|text\/plain)\b/i;

/** DNS lookup that REFUSES non-public answers. It runs at connection time, on the very address the socket will use, so there is no gap to rebind in. */
function guardedLookup(opts: FetchOptions): LookupFunction {
  return (hostname, options, callback) => {
    const resolve = opts.testOnly?.resolve
      ? opts.testOnly.resolve(hostname)
      : new Promise<{ address: string; family: number }[]>((res, rej) => dns.lookup(hostname, { all: true, verbatim: true }, (e, a) => (e ? rej(e) : res(a))));
    resolve.then((addrs) => {
      if (addrs.length === 0) return callback(Object.assign(new Error("no address"), { code: "ENOTFOUND" }) as NodeJS.ErrnoException, "", 4);
      // ONE non-public answer refuses the host: a name that mixes public and private addresses is exactly what an attacker would publish.
      if (!opts.testOnly?.allowPrivateAddresses && addrs.some((a) => !isPublicAddress(a.address))) return callback(Object.assign(new Error(NOT_PUBLIC), { code: "EUNSAFE" }) as NodeJS.ErrnoException, "", 4);
      const wanted = (options as { all?: boolean }).all;
      if (wanted) (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, addrs);
      else callback(null, addrs[0]!.address, addrs[0]!.family);
    }, (e: NodeJS.ErrnoException) => callback(e, "", 4));
  };
}

function statusMessage(status: number): string {
  if (status === 401 || status === 403) return "The website refused access (the page may need a login, or the site blocks automated visitors).";
  if (status === 404 || status === 410) return "The page was not found (404). Check the address.";
  if (status === 429) return "The website says it received too many requests. Try again later.";
  if (status >= 500) return "The website reported an error. Try again later.";
  return `The website answered with an unexpected status (${status}).`;
}

function decode(body: Buffer, encoding: string, max: number): Buffer {
  const enc = encoding.trim().toLowerCase();
  if (!enc || enc === "identity") return body;
  const limit = { maxOutputLength: max + 1 };
  try {
    if (enc === "gzip" || enc === "x-gzip") return zlib.gunzipSync(body, limit);
    if (enc === "deflate") return zlib.inflateSync(body, limit);
    if (enc === "br") return zlib.brotliDecompressSync(body, limit);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new PermanentError(`That page is larger than ${Math.round(max / 1024 / 1024)} MB.`);
    throw new PermanentError("The website sent a page that could not be read.");
  }
  throw new PermanentError("The website sent a page in a format that is not supported.");
}

function requestOnce(url: URL, opts: FetchOptions, timeLeftMs: number, max: number, signal: AbortSignal): Promise<{ status: number; location?: string; contentType: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.request(url, {
      method: "GET", lookup: guardedLookup(opts), timeout: Math.min(10_000, timeLeftMs), agent: false, signal, // no shared socket pool: nothing carries over between requests
      headers: { "user-agent": "SupportFlowBot/1.0 (knowledge import)", accept: "text/html,application/xhtml+xml,text/plain;q=0.9", "accept-encoding": "identity", "accept-language": "en,*;q=0.5" },
    }, (res) => {
      const status = res.statusCode ?? 0;
      const type = String(res.headers["content-type"] ?? "");
      if (status >= 300 && status < 400 && res.headers.location) { res.resume(); return resolve({ status, location: String(res.headers.location), contentType: type, body: Buffer.alloc(0) }); }
      if (status < 200 || status >= 300) { res.resume(); return reject(new PermanentError(statusMessage(status))); }
      if (!TYPES.test(type)) { res.resume(); return reject(new PermanentError("That address is not a web page (it is a file or media). Upload files with the upload form instead.")); }
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > max && !res.headers["content-encoding"]) { res.resume(); return reject(new PermanentError(`That page is larger than ${Math.round(max / 1024 / 1024)} MB.`)); }
      const parts: Buffer[] = []; let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > max) { req.destroy(); return reject(new PermanentError(`That page is larger than ${Math.round(max / 1024 / 1024)} MB.`)); }
        parts.push(c);
      });
      res.on("end", () => {
        try { resolve({ status, contentType: type, body: decode(Buffer.concat(parts), String(res.headers["content-encoding"] ?? ""), max) }); } catch (e) { reject(e); }
      });
      res.on("error", () => reject(new PermanentError("The connection to the website broke while the page was loading.")));
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "EUNSAFE") return reject(new PermanentError(NOT_PUBLIC));
      if (e.code === "ENOTFOUND" || e.code === "EAI_AGAIN") return reject(new PermanentError("That website name could not be found. Check the address."));
      if (e.code === "ETIMEDOUT" || e.code === "ECONNRESET" && /timeout/.test(e.message)) return reject(new PermanentError("The website took too long to answer."));
      if (e.code === "ECONNREFUSED" || e.code === "EHOSTUNREACH" || e.code === "ENETUNREACH") return reject(new PermanentError("The website could not be reached."));
      if (/certificate|SSL|TLS|self.signed|altname/i.test(`${e.code ?? ""} ${e.message}`)) return reject(new PermanentError("The website's security certificate is not valid, so the page cannot be fetched safely."));
      reject(new PermanentError("The page could not be fetched."));
    });
    req.end();
  });
}

/**
 * Downloads ONE public web page with every limit the policy needs: public addresses only (checked at connect time and on every
 * redirect), standard ports, at most 3 redirects, 20 s overall, 5 MB after decompression, HTML or plain text only.
 * Cookies, credentials and authentication headers are never sent. Every failure is a PermanentError written for the administrator.
 */
export async function fetchWebPage(address: string, opts: FetchOptions = {}): Promise<FetchedPage> {
  const max = opts.maxBytes ?? MAX_WEB_BYTES, deadline = Date.now() + (opts.deadlineMs ?? 20_000), maxRedirects = opts.maxRedirects ?? 3;
  const check = (a: string) => {
    try { return checkWebUrl(a, { allowPort: opts.testOnly?.allowPort === undefined ? undefined : String(opts.testOnly.allowPort) }); } catch (e) { if (e instanceof UnsafeUrlError) throw new PermanentError(e.message); throw e; }
  };
  let url = check(address);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const left = deadline - Date.now();
    if (left <= 0) throw new PermanentError("The website took too long to answer.");
    let timer: NodeJS.Timeout | undefined;
    const ac = new AbortController();
    const r = await Promise.race([
      requestOnce(url, opts, left, max, ac.signal),
      new Promise<never>((_, rej) => { timer = setTimeout(() => { ac.abort(); rej(new PermanentError("The website took too long to answer.")); }, left); }),
    ]).finally(() => clearTimeout(timer));
    if (r.location) {
      let next: string;
      try { next = new URL(r.location, url).toString(); } catch { throw new PermanentError("The website redirected to an invalid address."); }
      url = check(next); // the redirect target goes through the same policy as the original address
      continue;
    }
    return { bytes: r.body, contentType: r.contentType, finalUrl: url.toString() };
  }
  throw new PermanentError("The website redirected too many times.");
}
