import type { GenerationProvider, GenerationRequest, GenerationResult, ToolCallRequest, ToolCallResult } from "./generation.ts";
import { ProviderError } from "./types.ts";

export interface ResilientOptions {
  /** Extra tries on the SAME model after a transient error. Default: 0 when a fallback exists (the next model is the retry), else 1. */
  retriesPerModel?: number;
  backoffMs?: number;
  /** How long a model that just failed is skipped (circuit breaker). */
  cooldownMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Tries each provider in order. Observed on 2026-12-03 with a real key: the newest models answered 503 "high demand" for
 * long stretches (each failing call took 3 to 7 s) while the cheaper ones stayed up and answered in under a second. A
 * customer-facing assistant must not hang its availability, or its latency, on one model.
 *
 *  - transient error (429/5xx/timeout/network): next model (or a short retry if there is no fallback)
 *  - 404 (model retired / not available to this key): next model
 *  - any other error (400 bad request, 401/403 bad key, ...): throw immediately; another model won't fix it
 *  - CIRCUIT BREAKER: a model that just failed is skipped for `cooldownMs`, so one outage costs the first caller a few
 *    seconds, not every customer. If every model is cooling down we still try them all (never fail closed).
 * The result says which model really answered.
 */
export class ResilientGenerationProvider implements GenerationProvider {
  readonly id: string;
  private readonly chain: GenerationProvider[];
  private readonly retries: number;
  private readonly backoffMs: number;
  private readonly cooldownMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly openUntil = new Map<GenerationProvider, number>();

  constructor(chain: GenerationProvider[], opts: ResilientOptions = {}) {
    if (chain.length === 0) throw new Error("ResilientGenerationProvider needs at least one provider");
    this.chain = chain;
    this.id = chain.map((p) => p.id).join(" → ");
    this.retries = opts.retriesPerModel ?? (chain.length > 1 ? 0 : 1);
    this.backoffMs = opts.backoffMs ?? 600;
    this.cooldownMs = opts.cooldownMs ?? 60_000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
  }

  /** Models currently being skipped (for logs/tests). */
  cooling(): string[] {
    const t = this.now();
    return this.chain.filter((p) => (this.openUntil.get(p) ?? 0) > t).map((p) => p.id);
  }

  generateJson(req: GenerationRequest): Promise<GenerationResult> {
    return this.run((p) => p.generateJson(req));
  }

  callTools(req: ToolCallRequest): Promise<ToolCallResult> {
    return this.run((p) => p.callTools(req));
  }

  private async run<T extends { model?: string }>(call: (p: GenerationProvider) => Promise<T>): Promise<T> {
    const t = this.now();
    const healthy = this.chain.filter((p) => (this.openUntil.get(p) ?? 0) <= t);
    const order = healthy.length > 0 ? healthy : this.chain;
    let last: unknown;
    for (const provider of order) {
      for (let attempt = 0; attempt <= this.retries; attempt++) {
        try {
          const res = await call(provider);
          this.openUntil.delete(provider);
          return { ...res, model: res.model ?? provider.id };
        } catch (err) {
          last = err;
          if (!(err instanceof ProviderError)) throw err;
          if (err.status === 404) { this.openUntil.set(provider, this.now() + 10 * 60_000); break; } // retired: don't ask again for a while
          if (!err.transient) throw err;
          if (attempt < this.retries) await this.sleep(this.backoffMs * (attempt + 1));
        }
      }
      if (this.openUntil.get(provider) === undefined || (this.openUntil.get(provider) ?? 0) <= this.now()) this.openUntil.set(provider, this.now() + this.cooldownMs);
    }
    throw last;
  }
}
