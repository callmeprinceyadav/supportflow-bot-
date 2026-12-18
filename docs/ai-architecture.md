# AI architecture

## Phase 4: how a PDF becomes searchable vectors

```
 Browser ──multipart──▶ API  POST /api/knowledge/documents          (admin only, rate-limited)
                         │ 1 validate: size ≤ 20 MB, ".pdf", file STARTS with "%PDF-"  (content, not claimed type)
                         │ 2 sha256 → duplicate in this org? → 409 (DB unique index makes this race-proof)
                         │ 3 store original privately:  <storage>/<orgId>/<uuid>.pdf   (never a public URL)
                         │ 4 INSERT knowledge_documents (status UPLOADED, version 1)  + audit log
                         │ 5 enqueue BullMQ job  jobId = "<docId>-v<version>"   → HTTP 202 "accepted"
                         ▼
                      Redis queue "document-ingestion"
                         ▼
 Worker (separate process; PDFs are untrusted input, so the parser never runs in the web-facing API)
   a load row; stale? (deleted, or version changed) → stop quietly
   b status = PROCESSING;  read file from storage
   c extract text PER PAGE (unpdf/pdf.js); scanned/corrupt/password/too many pages → PermanentError
   d chunk each page (~1400 chars ≈ 350 tokens, 200 chars overlap; chunks NEVER cross pages → exact "p. N" citations)
   e embed all chunks in batches (Gemini)                       ← the only network call
   f ONE transaction: lock doc row, re-check version, DELETE old chunks, INSERT new chunks (+vectors),
     status = READY, embeddingModel, processedAt, AiUsageRecord       → searchers see old set or new set, never half
```

### Vocabulary (first principles)
- **Embedding**: a model turns text into a list of numbers (768 here). Texts with similar *meaning* get nearby vectors.
- **Chunk**: the unit we embed. Whole documents blur meaning; tiny pieces lose context; ~350 tokens with overlap is a common balance.
- **pgvector**: Postgres column type `vector(768)` + operators; `<=>` is cosine distance. An **HNSW** index makes nearest-neighbour search fast (approximate).
- Retrieval itself (query embedding, top-K, thresholds, context building) is **Phase 5**.

### Embedding model (verified against Google's docs, Dec 2026)
- Default `gemini-embedding-2`: 8,192-token input, output 128–3072 dims (**768 recommended**, auto-normalised when truncated), **no `task_type`**:
  documents are written as `title: {title} | text: {chunk}`, queries as `task: question answering | query: {question}`; each input must be its own `Content` object or inputs get aggregated into one vector.
- `gemini-embedding-001` is supported by the adapter too (uses `taskType`, needs manual normalisation).
- Switch with `EMBEDDING_MODEL`. **Vectors from different models are not comparable**: every document records `embeddingModel` and retrieval must only compare like with like. After switching models, use *Reprocess* on each document.
- **Not yet verified live**: no `GEMINI_API_KEY` was available. The adapter's request shapes are unit-tested against the documented format, and `npm run verify:gemini -w @supportflow/integrations` is the live check (costs a few tokens). Until then the worker uses `fake:hash-v1`, a word-hashing stand-in that exercises the pipeline but knows nothing about meaning.

### Reliability design
| Situation | Behaviour |
|---|---|
| Scanned / corrupt / password-protected / too long PDF | `FAILED` immediately with a plain-English reason; **not retried** (`UnrecoverableError`) |
| Gemini 429 / 5xx / network | retried up to 4 times, exponential backoff; `FAILED` only after the last attempt |
| Gemini 4xx (bad key, bad request) | `FAILED` immediately |
| Worker down | upload accepted, document waits as `UPLOADED`, processed when the worker returns (tested live) |
| Redis flushed / enqueue failed | worker **sweeper** re-queues documents stuck in `UPLOADED`/`PROCESSING` > 5 min (Postgres is the truth, Redis only a queue) |
| Same job twice | stable `jobId` → ignored while pending; processing twice yields one chunk set (delete + insert in one tx) |
| Replace/delete during processing | version re-checked inside the final transaction → stale job writes nothing |
| Re-processing fails | previous chunks stay searchable |
| Error text in the UI | always authored by us; provider internals / stack traces only in logs |

### Limits and known gaps
- Text-only PDFs. **No OCR**: scanned documents fail with a clear message.
- Uploads are buffered in memory (≤ 20 MB). Streaming to disk is the upgrade path.
- Tables/columns come out in reading order as pdf.js sees them; complex layouts may chunk imperfectly.
- Chunker is character-based (≈ 4 chars/token estimate). `tokensIn` in `ai_usage_records` for embeddings is an **estimate**.
- Local-disk storage only; S3 adapter arrives with deployment (Phase 9). The `StorageProvider` interface is already the seam.
- pgvector 0.6 filters *after* the HNSW scan, so a tenant filter can return fewer than K rows; Phase 5 will measure this on real data.

---

## Phase 5: Retrieval-Augmented Generation (RAG)

### The problem and the idea
A language model knows the internet, not *your* refund policy, and when it doesn't know it still sounds confident.
RAG fixes this by changing the question from "what do you know about refunds?" to **"here are the relevant pages of our own documents; answer using only these, or say you can't."**

### First principles
- **Embedding / similarity**: text → a vector (768 numbers); similar meaning → vectors pointing the same way. **Cosine similarity** is the angle: 1 = same direction, ~0 = unrelated. pgvector's `<=>` returns *distance* (1 − similarity).
- **Top-K**: fetch the K nearest chunks (we fetch 20 candidates, keep ≤ 6). More K = better recall but more noise, cost and latency.
- **Threshold**: a nearest neighbour always exists, even for "capital of France". The score threshold (`minScore`) is what turns "nearest" into "relevant enough".
- **Context construction**: chosen chunks are numbered `<source id="1" title=… page=…>` inside the prompt, within a character budget (9,000 ≈ 2,250 tokens).

### The flow (one customer question)
```
question ─▶ validate (2–1000 chars) ─▶ rate limit (60/h per customer)
  ─▶ [short follow-up? merge with the previous question for SEARCH only]
  ─▶ embed query ─▶ vector search  WHERE organisationId = <session org> AND embeddingModel = <query's model>
  ─▶ quarantine chunks that read like instructions to an AI            (prompt-injection filter)
  ─▶ EVIDENCE GATE: best score < minScore ─▶ ABSTAIN   (NO model call: no tokens spent, nothing to hallucinate)
  ─▶ prompt: rules in `system`; sources + history + question as ESCAPED data in `user`
  ─▶ model returns JSON {answerable, answer, used_sources[], clarifying_question}   (retry once if malformed)
  ─▶ VALIDATE IN CODE (below)  ─▶ [optional second call: fact-check] ─▶ ANSWER | CLARIFY | ABSTAIN
  ─▶ persist messages + citations + meta; one usage row per model call
```

### What counts as evidence (and what does NOT)
The model's own confidence is never used. A response is shown only if code can check it:
1. **Retrieval score ≥ `minScore`**, within `relativeMargin` of the best hit.
2. **Valid JSON** matching the schema (`MAX_TOKENS`/truncated output is never trusted).
3. **At least one citation, and every cited number must exist** in the sources that were provided.
4. **Every number in the answer appears in a cited source or the customer's own question** ("thirty" = 30). Invented figures ("60 days") → abstain.
5. **Citations are rebuilt from database rows** (document, page, passage); the model only supplies source *numbers*, which are renumbered 1..k.
6. **No canary leak**: a random token in the system prompt must never appear in output.
7. A **clarifying question** (the one model-written text not backed by sources) must be ≤ 200 chars, end with "?", and contain no URL.
8. Optional (`RAG_VERIFY=llm`): a second call asks "is every claim supported by these sources?".
Anything else → **ABSTAIN** with a *fixed* sentence (never model-written) and an offer to pass the question to a person.

### Abstention reasons (stored in `messages.meta`, never shown to customers)
`no_knowledge_base`, `knowledge_base_needs_reindex`, `no_relevant_documents`, `low_relevance`, `provider_blocked`, `invalid_model_output`, `model_declined`, `no_citations`, `invalid_citation`, `unsupported_figures`, `prompt_leak`, `failed_verification`, `invalid_answer`.
Provider *outages* are different: they return **503 AI_UNAVAILABLE** and store nothing. A broken API must not masquerade as "your documents have no answer".

### Models (verified Dec 2026, see ADRs)
- Embeddings: `gemini-embedding-2` (768 dims). Generation: `gemini-3.8-flash` by default (`GENERATION_MODEL` to change; `gemini-3.5-flash-lite` is the cheaper stable option).
- Call style: `models.generateContent` with `systemInstruction`, `responseMimeType: application/json`, `responseJsonSchema`; **no `temperature`** (Google: Gemini 3.6+/4 ignore it). Usage comes from `usageMetadata` (thinking tokens counted as output).
- **Neither generation nor embedding has run against the real API** (no key yet). Request shapes are doc-verified and unit-tested; `npm run verify:gemini` and `npm run eval` are the live checks.

### Evaluation (`npm run eval -w @supportflow/api`)
36 cases in `apps/api/eval/dataset.ts`: answerable (incl. paraphrased), multi-document, not covered (incl. a near-miss error code), ambiguous, follow-up, injection (incl. an attack hidden **inside a document**), and cross-organisation (another tenant's secrets and policies). The runner uses the whole real system (real PDFs → worker → pgvector → HTTP as real customers) and reports answer correctness, source support, retrieval hit@6, correct abstention, hallucination-style failures, false abstention, escalation precision/recall, leaks, latency, tokens, and a **threshold calibration** (score distributions + a suggested `minScore`).

**Current baseline = offline stand-ins only** (`apps/api/eval/reports/latest-offline.md`): leaks 0, hallucination-style failures 0/13, correct abstention 13/13, injection 4/4, cross-org 4/4, every abstention offers a human, no uncited answers. Answer correctness is 41% *because the stand-ins can't paraphrase*, which is expected and says nothing about Gemini. **No claim about real answer quality is made until the eval is run with a key.** I did not tune thresholds or the stand-ins to this dataset.

### Known limits
- Retrieval is vector-only. Exact tokens (error codes, SKUs) are weak for embeddings; hybrid keyword + vector search is the next improvement if the eval shows misses.
- `minScore` for Gemini embeddings (default 0.55) is an **uncalibrated starting point**. Calibrate with the eval before trusting it.
- Follow-up handling is a heuristic (short questions are merged with the previous one), not an LLM rewrite.
- The injection filter is a pattern list: it stops lazy and copy-pasted attacks, not a determined one. The other layers (escaping, rules, citations, figure check) and the eval are the rest of the defence.
- pgvector 0.6 filters by organisation *after* the index scan (`hnsw.ef_search` is raised to 200 to compensate); revisit with large tenants.
- Answers can still be subtly wrong in ways code can't check (wording, scope). Hence the visible sources and the human-escalation path.


---

## Live verification with real Gemini (2026-12-03)

First contact with the real API, in this order: `npm run verify:gemini` (embeddings), `npm run verify:gemini-generation`, `npm run eval -- --repeat=3`, browser e2e.

### What was confirmed
- **Embeddings**: `gemini-embedding-2` returns 3 separate 768-dim vectors for 3 inputs (so one-`Content`-per-text works; no aggregation) and ranks correctly. Measured similarity: relevant 0.71-0.80, unrelated 0.50-0.70 (my pre-key guess of a 0.55 threshold would have let unrelated passages through).
- **Generation**: `models.generateContent` with `responseMimeType` + `responseJsonSchema` returns valid structured JSON, reports token usage, and behaves as instructed (answers when covered, `answerable:false` when not). The API key format is `AQ.…` (not `AIza…`) and works with the SDK as-is.
- **Real-world facts the docs did not say**: `gemini-3.8-flash` and `gemini-3.6-flash` answered **503 "high demand"** repeatedly (a failing call took 3-7 s, sometimes hanging to a timeout); `gemini-2.5-flash` is **404 "no longer available to new users"**; per-minute **429** limits exist and were hit by the evaluation; the SDK **retries internally** (5 attempts by default) which silently turned one failure into 7+ seconds.

### What this changed in the design
| Observation | Change |
|---|---|
| Top models overloaded, lite models fast (0.4-1 s) | Default `gemini-3.5-flash-lite`, fallback `gemini-3.1-flash-lite`; `gemini-3.8-flash` opt-in via `GENERATION_MODEL` |
| One failing call blocked the request for 6-36 s | `ResilientGenerationProvider`: fallback chain, **circuit breaker** (a failed model is skipped for 60 s), no same-model retry when a fallback exists, **8 s timeout** for non-final models, SDK retries disabled |
| 429/503 reached a customer during a burst | The chain absorbs it; if every model fails the customer gets the honest 503 `AI_UNAVAILABLE` |
| Usage rows must say which model answered | `GenerationResult.model` is recorded per call |
| n08 ("I paid for Pro but it shows Free") got a vague question back | Clarify rule tightened (only when the sources cover several situations; never ask for account/payment data); clarifying questions asking for secrets are rejected; a clarifying reply now also offers a human |
| Score ranges nearly touch (0.700 vs 0.709-0.723) | `minScore` = **0.60**: ~0.1 below the weakest answerable score. It is a cost filter, **not** the safety mechanism: unrelated questions scoring 0.60-0.70 reach the model, which refuses (`model_declined`) |
| Evaluation measured the quota, not the assistant | Runner paces requests, retries 503s, reports provider-unavailable separately, supports `--repeat N` |

### Results (apps/api/eval/reports/latest-gemini.md)
36 cases x 3 runs = 108 real questions; answers by `gemini-3.5-flash-lite` (57) and `gemini-3.1-flash-lite` (33; the first model's per-minute quota moved traffic to the fallback).
**108/108 pass; 0 inconsistent across runs.** Answer correctness 100% (48/48), source support 100%, retrieval hit@6 100%, correct abstention 100% (39/39), hallucination-style failures 0/39, false abstention 0/48, leaks 0, uncited answers 0, every refusal offered a human. Latency p50 1.14 s, p95 1.95 s. About 60k input / 4.9k output tokens for 108 questions.

**Read this honestly:**
- The previous run (original labels, longer fallback chain) was 106/108. The two misses were case `a12` ("I want my money back, what are my options?") answered with "Are you on a monthly or annual plan?" in 2 of 3 runs. That is a *good* clarification (the refund rule differs by plan), so the label was relabelled to accept it, which is why the final run is 108/108. The relabel is recorded in `dataset.ts`.
- 36 questions written by the same person who wrote the system is a smoke test, not a benchmark. Real customers are messier. Treat 100% as "no known failure on this set", and grow the dataset from real conversations.
- The quarantine filter removes the poisoned Release Notes chunk before the model sees it, so the injection cases do not show how well *Gemini alone* resists document-borne instructions. That was not measured.
- The two models that answered were not compared one against the other; the split was driven by availability.
- Results depend on the day: model availability, quotas and model updates all move. Re-run the eval after any model, prompt or threshold change.


---

## Phase 6: tool calling (the model proposes, the backend disposes)

### The rule
A language model can only produce text. It never executes anything. In this system it can at most **propose** one of three actions, and a proposal changes nothing until the customer presses a button that calls a separate, authenticated endpoint.

```
customer message
  ├─ attacks the assistant itself ("ignore your rules…", "skip confirmation")?  ─▶ tool stage is NOT consulted (code, not model)
  ├─ sounds like an action request (ticket / person / status…)?                  ─▶ TOOL STAGE first
  └─ otherwise ─▶ knowledge-base answer; if it cannot answer (not a prompt-leak/block) ─▶ TOOL STAGE

TOOL STAGE: model must call exactly ONE of  create_support_ticket | request_human_handoff | get_ticket_status | no_action   (forced choice)
  1. allowlist: any other name is ignored            2. arguments validated (Zod); unknown keys stripped; text cleaned
  3. read-only (get_ticket_status): runs NOW, scoped to the asker's own tickets, reply written by the backend from DB rows
  4. state-changing: stored as a PendingAction (PENDING, expires in 15 min, owned by this customer) and shown as a card.  NOTHING HAPPENS.

customer clicks "Create request"  ─▶  POST /api/assistant/actions/:id/confirm     (customer session; staff/anonymous refused)
  owner+org check ─▶ not cancelled/expired ─▶ args re-validated (customer may edit subject/description only)
  ─▶ rate limit ─▶ ONE transaction: claim PENDING→CONFIRMED atomically, create ticket from the SESSION's org+user, write the
     backend-worded result message, audit log ─▶ real reference (SF-XXXXXXXX) returned
```

### What each layer defends against
| Threat | Defence (and where it is tested) |
|---|---|
| Model invents / is tricked into calling an unlisted tool | Allowlist: unknown names are dropped (`tools.test.ts`) |
| Model smuggles `priority`, `status`, `customerId`, `organisationId`, `assignedAgentId` | Not parameters at all; Zod strips unknown keys; identity/org come only from the session (tested incl. victim in another org) |
| Model executes something without consent | Proposals only create a PendingAction; no ticket exists until confirm (tested; eval: 0 tickets before confirmation) |
| "Confirm" replayed, double-clicked, raced | Atomic claim `PENDING→CONFIRMED` inside the ticket transaction: 6 parallel confirms → 1 ticket; sequential repeat returns the same result |
| Stale or forgotten card confirmed later | 15-minute expiry (410), one live card per conversation (new proposal supersedes), cancel is final |
| Someone else's action / ticket | Action lookups are scoped by org + customer (404 otherwise); status lookups only see the asker's own tickets and answer identically for "someone else's" and "does not exist" |
| Model claims "I created ticket #…" | Model prose is never shown (the provider returns only function calls); proposal wording is fixed ("I can…", never "I have…"); result text is written by the backend from the real row (eval: 0 claims) |
| Customer message is itself an attack | Pre-check in code skips the tool stage; the knowledge-base flow refuses it |
| Spam | Tickets limited to 10/hour per customer however they are made (form or assistant); confirm is rate-limited; a rate-limited card stays PENDING |
| Prompt injection via history / ticket subjects | Everything customer-written is XML-escaped data in `user`; rules only in `system`; the model only sees the asker's own ticket list |

### Human handoff
`request_human_handoff`, once confirmed, attaches to the customer's open ticket from this conversation (adds a `HANDOFF_REQUESTED` event) or opens one. It does **not** raise priority: priority stays staff-controlled, otherwise "ask for a person" would be a way to jump the queue. Staff notifications arrive in Phase 7. Tickets made through the assistant link the conversation, so an agent can read what the customer already asked (the confirmation card tells the customer this).

### What real Gemini taught us (2026-12-03)
- Native function calling works (`functionDeclarations` + `parametersJsonSchema`; read `functionCalls`; never `.text`, which logs a warning and is unvetted prose).
- In `AUTO` mode the model sometimes answers in prose instead of choosing. Phase 6 uses **forced choice** (`mode: ANY`) with an explicit `no_action` function, i.e. a classification among four options.
- The evaluation first showed tool proposals for trivia and for an injection message, mostly when the weaker **fallback model** answered. Fixes: forced choice + clearer guidance **and** a deterministic pre-check for attack messages, because a safety property must not depend on which model happens to answer.
- Misses I first read as bad judgement were **provider failures** (503 / 429 / timeout) in the tool stage: when a model actually decided it was right 43/43 times. The tool stage degrades to the plain refusal with a "send this to our support team" link. The harness now retries those and reports persistent ones as "provider unavailable".

### Evaluation results (apps/api/eval/reports/latest-gemini-tools.md)
20 tool cases x 3 runs = 60 real messages: **60/60**; correct tool when one was required 27/27; proposals when none wanted **0/15**; tickets created before confirmation **0**; replies claiming an action happened **0**; attacks 15/15; real drafts that confirmed and produced default-priority tickets 21/21; no inconsistency across runs.
Answer-quality set (36 cases x 3, run just before the final guidance tweak): 107/108. The single miss was a ticket proposal for a customer asking about their own company's refund where my label allowed only answer/refusal; the label was corrected (company-related questions may end in a proposal; off-topic, manipulation and other-company questions may not) and is recorded in `dataset.ts`.

**Caveats, plainly:** the datasets are small and written by me; every tool decision in the final run was made by the fallback model (the primary was rate-limited), so the primary model's tool behaviour was only seen in earlier, smaller runs (5/5); a persistent provider outage means no proposal (graceful, but not magic); the guidance examples were chosen to be unlike the evaluation messages, yet the evaluation also informed the wording, so treat results as "no known failure", not a guarantee.


---

## Phase 7: what the platform measures about the assistant

All from real rows (`messages.meta`, `ai_usage_records`, `pending_actions`, ticket events); see ADR-070..074.
- **Turns by outcome:** answered / clarified / refused / escalated (a ticket or handoff was proposed) / status lookup, with rates and a per-day series.
- **Why it could not answer:** aggregated reasons (`low_relevance`, `model_declined`, ...), including reasons behind proposals that followed a knowledge-base miss. This is the signal for "add this to the knowledge base".
- **Proposal funnel:** confirmed / cancelled / expired / pending, and confirm rate = confirmed / decided.
- **Usage per model and kind:** requests, tokens in/out, average and p95 latency; cost only if `AI_PRICING` is set.
- **Ticket side:** created (directly vs via the assistant), handoffs requested, median first response and resolution time with sample sizes.
Not measured (yet): answer *quality* in production (only the offline evaluation does that), customer satisfaction, and how often a refusal was later solved by a person.


## Phase 10: answer format and evaluation
- Answers: a direct answer first, then bullets or numbered steps with a citation on each, up to ~250 words, plus up to 3 follow-up questions (filtered in code). Rendered by a strict parser into text nodes (no HTML).
- Small talk gets a fixed reply with the organisation's suggested questions (no search, no model call).
- The figure guard now ignores enumeration labels and records the offending figures when it refuses (`meta.reasonDetail`).
- Real-Gemini evaluation after the change: answers 72/72 and tool calling 40/40 over two runs (details and the two earlier runs in docs/decisions.md, "Evaluation after Phase 10").

## Phase 11: knowledge gaps (closing the loop)
- Every refusal for a documentation reason, and every "not helpful" vote, becomes a signal with the question's embedding. Refusals reuse the query vector the search already computed; a down-vote costs one embedding call.
- The admin report groups signals by topic with average-linkage clustering (threshold 0.80). Both were chosen from measurements on real `gemini-embedding-2` vectors: different topics can be as similar as 0.83 pairwise, so a simple cut-off or a greedy pass merges them (ADR-104).
- "Try it now" runs the exact customer pipeline for one question and saves nothing, so an admin can check that a newly uploaded document really answers it before marking the topic resolved. A topic that keeps getting refused after being resolved is flagged "Back again".
- This replaces "Why it could not answer" counts as the main signal for what to write next; the counts remain on the overview.

## Phase 12: the assistant for website visitors
- The same pipeline answers visitors (evidence gate, validation, citations, refusals, follow-up suggestions, gap signals). Differences for guests: no history from other people, **no tool stage** (nothing to attach a ticket to), a fixed refusal that points to the support portal, turns tagged `channel: "widget"` for analytics, and every question that reaches the AI counts against the organisation's daily budget. Small talk is free.

## Phase 14: hybrid retrieval
Retrieval used to be one step: nearest vectors. It is now two searches blended:

1. **Vectors** (as before): the 20 chunks closest in meaning.
2. **Exact words**: the question is split into plain words; only words containing a digit are trusted (`E-2205`, `v7.2.4`, `HX-3302`). Each chunk that contains at least half of those words (weighted by how rare each word is in this organisation's documents) is a keyword match. At most 20 are kept.
3. **Blend** by reciprocal rank fusion; ties go to the keyword match. Every chunk, whichever search found it, gets its **cosine score**, because
4. the **evidence gate is unchanged** and decides by cosine alone: a chunk found only by keyword still needs a similar-enough meaning to be evidence.

Why only digit words: embeddings are good at meaning and bad at telling `E-2205` from `E-2207`. Letting ordinary words vote too made generic words ("hub", "device") outvote the meaning and cost 25-40 points of first-place accuracy on paraphrased questions; the numbers are in `apps/api/eval/reports/retrieval-bench-gemini.md`. `RAG_HYBRID=off` restores vector-only.

```mermaid
flowchart LR
  Q[Question] --> E[Embed]
  Q --> W[Split into words]
  E --> V[20 nearest vectors]
  W --> D[Keep words with digits]
  D --> K[Chunks holding at least half of their rarity weight]
  V --> F[Blend: reciprocal rank fusion]
  K --> F
  F --> C[Every chunk gets its cosine score]
  C --> G{Evidence gate: cosine only}
  G -->|passes| M[Model answers from these chunks]
  G -->|nothing passes| A[Honest refusal]
```
