/**
 * Measures what "poll the unread count every 20 s" costs the SERVER, to justify polling over push (SSE) with numbers.
 * Runs the app in-process against the TEST database/Redis (never the dev data): `npm run bench:polling -w @supportflow/api`.
 * Loopback only: this is server CPU + Redis, NOT network latency, and a single machine with a single Node process.
 */
import { Client, newCustomer, newOrg, startTestApp } from "../test/helpers.ts";

const app = await startTestApp();
const org = await newOrg(app, "Bench Co");
const cust = await newCustomer(app, (await org.client.get("/org")).body.slug);
const url = `${app.baseUrl}/api/notifications/unread-count`;
const get = (c: Client) => fetch(url, { headers: { cookie: c.cookie! } });
const q = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!;

for (let i = 0; i < 50; i++) await get(cust.client); // warm-up (JIT + Redis cache)

app.resetQueryCount();
const lat: number[] = [];
for (let i = 0; i < 1000; i++) { const t = performance.now(); const r = await get(cust.client); await r.text(); lat.push(performance.now() - t); }
const dbQueries = app.queryCount();

const total = 6000, conc = 50;
let sent = 0, ok = 0;
const t0 = performance.now();
await Promise.all(Array.from({ length: conc }, async () => { while (sent++ < total) { const r = await get(cust.client); if (r.ok) ok++; await r.text(); } }));
const secs = (performance.now() - t0) / 1000;
const rps = ok / secs;

console.log(JSON.stringify({
  sequential: { requests: lat.length, p50Ms: +q(lat, 0.5).toFixed(2), p95Ms: +q(lat, 0.95).toFixed(2), p99Ms: +q(lat, 0.99).toFixed(2), databaseQueries: dbQueries },
  concurrent: { concurrency: conc, requests: ok, seconds: +secs.toFixed(2), requestsPerSecond: Math.round(rps) },
  // every open, VISIBLE tab polls once per 20 s => this many tabs fit in the measured throughput (one process, loopback, nothing else running)
  openTabsPerProcessAt20sPolling: Math.round(rps * 20),
}, null, 2));
await app.close();
