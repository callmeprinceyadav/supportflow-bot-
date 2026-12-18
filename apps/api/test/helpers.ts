import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Redis } from "ioredis";
import { HashEmbeddingProvider, LocalStorage, type GenerationProvider } from "@supportflow/integrations";
import { ScriptedGenerationProvider } from "@supportflow/integrations/testing";
import { defaultRagConfig, type RagConfig } from "../src/modules/assistant/rag-config.ts";
import { pino } from "pino";
import { createPrismaClient, type PrismaClient } from "@supportflow/db";
import { createApp } from "../src/app.ts";
import { defaultRateLimits, loadApiConfig, type RateLimitConfig } from "../src/config.ts";
import type { AppContext } from "../src/lib/context.ts";
import { disabledMailer, type Mailer } from "../src/lib/mailer.ts";
import type { HealthDeps } from "../src/modules/health/health.routes.ts";

export const ORIGIN = "http://127.0.0.1:3100";

export interface TestApp {
  ctx: AppContext;
  storageDir: string;
  /** Every (documentId, version) the API asked the worker to ingest. */
  enqueued: { documentId: string; version: number }[];
  baseUrl: string;
  queryCount: () => number;
  resetQueryCount: () => void;
  reset: () => Promise<void>;
  close: () => Promise<void>;
}

const HIGH = { limit: 100000, windowSec: 60 };
const relaxedLimits: RateLimitConfig = { loginPerIp: HIGH, loginPerEmail: HIGH, registerPerIp: HIGH, resetPerIp: HIGH, uploadPerUser: HIGH, assistantPerUser: HIGH, ticketCreatePerUser: HIGH, writePerUser: HIGH, writePerIp: HIGH, guestSessionPerIp: HIGH, guestSessionsPerOrg: HIGH, guestAssistantPerGuest: HIGH, guestAssistantPerIp: HIGH, guestVotePerGuest: HIGH };

export async function startTestApp(opts: { rateLimits?: Partial<RateLimitConfig>; health?: HealthDeps; generator?: GenerationProvider; rag?: Partial<RagConfig>; /** Skip the database truncate + Redis flush: for a SECOND app started mid-file, so it doesn't wipe the first app's data. */ keepData?: boolean; /** Send email through this (default: email off). */ mailer?: Mailer; /** Capture/inspect logs. */ logger?: import("pino").Logger; /** Point the app's Redis client somewhere else (e.g. a dead port) to test degraded modes. */ redisUrl?: string; /** Override config fields (e.g. production behaviour). */ config?: Partial<import("../src/config.ts").ApiConfig> } = {}): Promise<TestApp> {
  const dbUrl = process.env.DATABASE_URL_TEST;
  if (!dbUrl || !/test/.test(new URL(dbUrl).pathname)) {
    // Tests TRUNCATE tables. Refuse to run against anything that isn't obviously a test database.
    throw new Error("DATABASE_URL_TEST must be set and its database name must contain 'test'");
  }
  const redisUrl = `${process.env.REDIS_URL}/15`; // dedicated Redis logical DB, flushed by tests
  const config = loadApiConfig({ ...process.env, NODE_ENV: "test", EXPOSE_DEV_TOKENS: "true", DATABASE_URL: dbUrl, REDIS_URL: redisUrl });
  config.rateLimits = { ...relaxedLimits, ...opts.rateLimits };
  Object.assign(config, opts.config ?? {});

  // Count every Prisma operation so tests can assert "this request made no DB queries".
  let queries = 0;
  const prisma = createPrismaClient(dbUrl).$extends({
    query: { $allOperations: ({ args, query }) => { queries++; return query(args); } },
  }) as unknown as PrismaClient;
  const redis = new Redis(opts.redisUrl ?? redisUrl, { maxRetriesPerRequest: 1, ...(opts.redisUrl ? { retryStrategy: () => null, enableOfflineQueue: false } : {}) });
  redis.on("error", () => undefined); // a deliberately dead Redis must not crash the test process
  const storageDir = await mkdtemp(path.join(tmpdir(), "sf-test-storage-"));
  const enqueued: { documentId: string; version: number }[] = [];
  const embedder = new HashEmbeddingProvider(768);
  const ctx: AppContext = {
    prisma, redis, logger: opts.logger ?? pino({ level: "silent" }), config,
    storage: new LocalStorage(storageDir), mailer: opts.mailer ?? disabledMailer,
    jobs: { enqueueIngest: async (documentId, version) => { enqueued.push({ documentId, version }); } },
    ai: { embedder, generator: opts.generator ?? new ScriptedGenerationProvider([{ answerable: false, answer: "", used_sources: [], clarifying_question: "" }]) },
    rag: { ...defaultRagConfig(embedder.id, {}), ...opts.rag },
  };

  const app = createApp(ctx, opts.health ? { health: opts.health } : {});
  const server: Server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));

  const reset = async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE users, organisations, audit_logs RESTART IDENTITY CASCADE`, // CASCADE reaches every tenant table
    );
    await redis.flushdb();
  };
  if (!opts.keepData) await reset();

  return {
    ctx, storageDir, enqueued,
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    queryCount: () => queries,
    resetQueryCount: () => { queries = 0; },
    reset,
    close: async () => {
      await new Promise((r) => server.close(r));
      await Promise.allSettled([prisma.$disconnect(), redis.quit(), rm(storageDir, { recursive: true, force: true })]);
    },
  };
}

export interface Res { status: number; body: any; headers: Headers }

/** A tiny browser stand-in: keeps cookies between calls and sends an Origin like a real browser. */
export class Client {
  cookie: string | undefined;
  /** A website-widget guest token: sent as `Authorization: Bearer`, which makes the server ignore any cookie. */
  bearer: string | undefined;
  constructor(private baseUrl: string) {}

  async request(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<Res> {
    const headers: Record<string, string> = { ...extraHeaders };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET" && !("origin" in headers)) headers["origin"] = ORIGIN;
    if (this.cookie) headers["cookie"] = this.cookie;
    if (this.bearer) headers["authorization"] = `Bearer ${this.bearer}`;
    const res = await fetch(`${this.baseUrl}/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(";")[0]!;
      this.cookie = pair.endsWith("=") ? undefined : pair; // cleared cookie => forget it
    }
    const text = await res.text();
    let parsed: unknown = undefined;
    try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
    return { status: res.status, body: parsed, headers: res.headers };
  }
  /** multipart/form-data upload, like a browser <input type=file> + fields. */
  async upload(path: string, file: { data: Buffer | Uint8Array; filename: string; type?: string; field?: string } | null, fields: Record<string, string> = {}): Promise<Res> {
    const form = new FormData();
    if (file) form.append(file.field ?? "file", new Blob([file.data as BlobPart], { type: file.type ?? "application/pdf" }), file.filename);
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    const headers: Record<string, string> = { origin: ORIGIN };
    if (this.cookie) headers["cookie"] = this.cookie;
    if (this.bearer) headers["authorization"] = `Bearer ${this.bearer}`;
    const res = await fetch(`${this.baseUrl}/api${path}`, { method: "POST", headers, body: form });
    const text = await res.text();
    let body: unknown = undefined;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
    return { status: res.status, body, headers: res.headers };
  }
  get = (p: string, h?: Record<string, string>) => this.request("GET", p, undefined, h);
  post = (p: string, b?: unknown, h?: Record<string, string>) => this.request("POST", p, b ?? {}, h);
  patch = (p: string, b?: unknown) => this.request("PATCH", p, b ?? {});
  delete = (p: string) => this.request("DELETE", p);
}

let counter = 0;
export const uniq = (prefix: string) => `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}`;
export const PASSWORD = "correct-horse-battery";

/** Registers a brand-new organisation and returns a logged-in admin client. */
export async function newOrg(app: TestApp, name = "Acme Support") {
  const client = new Client(app.baseUrl);
  const email = `${uniq("admin")}@example.com`;
  const res = await client.post("/auth/register-organisation", { organisationName: name, name: "Admin", email, password: PASSWORD });
  if (res.status !== 201) throw new Error(`newOrg failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { client, email, userId: res.body.user.id as string, organisationId: res.body.activeOrganisationId as string };
}

/** Invites someone with `role`, accepts as a new account, returns their logged-in client. */
export async function addStaff(app: TestApp, admin: Client, role: "ADMIN" | "AGENT") {
  const email = `${uniq("staff")}@example.com`;
  const inv = await admin.post("/org/invitations", { email, role });
  if (inv.status !== 201) throw new Error(`invite failed: ${JSON.stringify(inv.body)}`);
  const client = new Client(app.baseUrl);
  const acc = await client.post("/auth/accept-invitation", { token: inv.body.devToken, name: "Staff", password: PASSWORD });
  if (acc.status !== 200) throw new Error(`accept failed: ${JSON.stringify(acc.body)}`);
  const me = await client.get("/auth/me");
  return { client, email, userId: me.body.user.id as string };
}

export async function newCustomer(app: TestApp, orgSlug: string) {
  const client = new Client(app.baseUrl);
  const email = `${uniq("cust")}@example.com`;
  const res = await client.post("/auth/register-customer", { organisationSlug: orgSlug, name: "Customer", email, password: PASSWORD });
  if (res.status !== 201) throw new Error(`customer failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { client, email, userId: res.body.user.id as string };
}

/** The widget settings a test admin turns on (a website, so the schema accepts `enabled`). */
export const WIDGET_ON = { enabled: true, allowedOrigins: ["https://www.example.com"], dailyLimit: 200, color: "#4338ca", title: "" };

/** Turns the website widget on for an organisation (as its admin) and returns a guest, like a visitor's chat iframe would. */
export async function newGuest(app: TestApp, admin: Client, slug: string, widget: Partial<typeof WIDGET_ON> = {}) {
  const set = await admin.patch("/org", { widget: { ...WIDGET_ON, ...widget } });
  if (set.status !== 200) throw new Error(`widget settings failed: ${set.status} ${JSON.stringify(set.body)}`);
  const client = new Client(app.baseUrl);
  const res = await client.post(`/embed/${slug}/session`, {});
  if (res.status !== 201) throw new Error(`guest session failed: ${res.status} ${JSON.stringify(res.body)}`);
  client.bearer = res.body.token as string;
  return { client, token: res.body.token as string };
}

export { defaultRateLimits };

/**
 * Writes READY documents with one chunk per page (and real offline embeddings) straight into the database, as if the
 * worker had ingested them. Returns ids so tests can assert on citations.
 */
export async function seedKnowledge(app: TestApp, org: { organisationId: string; userId: string }, docs: { title: string; pages: string[]; category?: string }[]) {
  const { prisma, ai } = app.ctx;
  const out: { id: string; title: string; chunkIds: string[] }[] = [];
  for (const d of docs) {
    const doc = await prisma.knowledgeDocument.create({
      data: { organisationId: org.organisationId, uploadedById: org.userId, title: d.title, originalFilename: `${d.title}.pdf`, category: d.category ?? null, storageKey: `${org.organisationId}/${uniq("k")}.pdf`, mimeType: "application/pdf", sizeBytes: 1, checksum: uniq("sum"), status: "READY", pageCount: d.pages.length, embeddingModel: ai.embedder.id, processedAt: new Date() },
    });
    const vectors = await ai.embedder.embedDocuments(d.pages.map((text) => ({ title: d.title, text })));
    const chunkIds: string[] = [];
    for (let i = 0; i < d.pages.length; i++) {
      const rows = await prisma.$queryRaw<{ id: string }[]>`
        INSERT INTO document_chunks (id, "organisationId", "documentId", "chunkIndex", "pageNumber", content, embedding)
        VALUES (gen_random_uuid(), ${org.organisationId}::uuid, ${doc.id}::uuid, ${i}, ${i + 1}, ${d.pages[i]!}, ${`[${vectors[i]!.join(",")}]`}::vector) RETURNING id`;
      chunkIds.push(rows[0]!.id);
    }
    out.push({ id: doc.id, title: d.title, chunkIds });
  }
  return out;
}

export const CORPUS_A = [
  { title: "Refund Policy", pages: [
    "REFUND POLICY Customers may request a full refund within 30 days of purchase. Refunds are issued to the original payment method within 5 to 10 business days.",
    "EXCEPTIONS Digital goods that have been downloaded are not eligible for a refund unless defective.",
  ] },
  { title: "Shipping Guide", pages: ["SHIPPING Orders are dispatched by courier within two business days. International parcels take 7 to 14 days."] },
  { title: "Account Help", pages: ["PASSWORD RESET To reset your password click Forgot password on the sign in page and follow the emailed link. The link expires after 24 hours."] },
];
