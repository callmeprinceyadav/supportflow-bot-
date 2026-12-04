import type { GenerationProvider, GenerationRequest, GenerationResult, ToolCall, ToolCallRequest, ToolCallResult } from "../ai/generation.ts";

type Step = string | object | Error | ((req: GenerationRequest) => string | object | Error | GenerationResult);

/**
 * TEST HELPER: a generation provider that returns pre-written responses in order (last one repeats) and records every
 * request it received, so tests can assert both what the pipeline accepted and exactly what it sent to the model.
 */
export class ScriptedGenerationProvider implements GenerationProvider {
  readonly id = "fake:scripted";
  readonly requests: GenerationRequest[] = [];
  /** Scratch space for step functions to leave notes for the test (e.g. which titles the prompt contained). */
  titles?: string[];
  private i = 0;
  steps: Step[]; // (no `constructor(public steps)`: the browser e2e runs this file in plain Node, which can't strip parameter properties)
  constructor(steps: Step[]) { this.steps = steps; }

  /** Replace the script and forget previous requests (between tests). */
  reset(...steps: Step[]) { this.steps = steps; this.i = 0; this.requests.length = 0; this.resetTools(); }

  /** Scripted TOOL proposals: each step is a list of calls, an Error, or a function of the request. The last step repeats. Default: no call. */
  toolSteps: (ToolCall[] | Error | ((req: ToolCallRequest) => ToolCall[] | Error))[] = [];
  readonly toolRequests: ToolCallRequest[] = [];
  private j = 0;
  resetTools(...steps: (ToolCall[] | Error | ((req: ToolCallRequest) => ToolCall[] | Error))[]) { this.toolSteps = steps; this.j = 0; this.toolRequests.length = 0; }

  async callTools(req: ToolCallRequest): Promise<ToolCallResult> {
    this.toolRequests.push(req);
    const raw = this.toolSteps.length ? this.toolSteps[Math.min(this.j++, this.toolSteps.length - 1)]! : [];
    const step = typeof raw === "function" ? raw(req) : raw;
    if (step instanceof Error) throw step;
    return { calls: step, inputTokens: 50, outputTokens: 10, finishReason: "STOP", blocked: false };
  }

  async generateJson(req: GenerationRequest): Promise<GenerationResult> {
    this.requests.push(req);
    const raw = this.steps[Math.min(this.i++, this.steps.length - 1)]!;
    const step = typeof raw === "function" ? raw(req) : raw;
    if (step instanceof Error) throw step;
    if (typeof step === "object" && step !== null && "inputTokens" in step) return step as GenerationResult;
    const text = typeof step === "string" ? step : JSON.stringify(step);
    return { text, inputTokens: 100, outputTokens: 20, finishReason: "STOP", blocked: false };
  }
}
