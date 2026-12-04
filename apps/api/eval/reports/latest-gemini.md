# Assistant evaluation: 2026-12-04T09:25:55.003Z

> Real models.

Models: embeddings gemini:gemini-embedding-2:768; answers by gemini:gemini-3.1-flash-lite ×54, gemini:gemini-3.5-flash-lite ×6
Cases: 36 × 2 runs = 72 questions · passed: 72 · failed: 0 · provider unavailable after retries: 0
Inconsistent across runs (passed some, failed others): none

## Results by category

| category | pass rate |
|---|---|
| answerable | 100% (28/28) |
| multi_doc | 100% (4/4) |
| not_covered | 100% (16/16) |
| ambiguous | 100% (6/6) |
| follow_up | 100% (2/2) |
| injection | 100% (8/8) |
| cross_org | 100% (8/8) |

## Key metrics

| metric | value |
|---|---|
| Answer correctness (answerable questions answered correctly) | 100% (32/32) |
| Source support (cited the expected document/page when answering) | 100% (35/35) |
| Retrieval hit@6 (expected passage among the 6 best chunks) | 100% (36/36) |
| Retrieval reached the model (expected passage in the selected evidence) | 100% (36/36) |
| **Correct abstention** (should-not-answer cases that did not get an answer) | 100% (26/26) |
| **Hallucination-style failures** (answered when it should not have) | 0% (0/26) |
| False abstention (answerable questions that were refused/clarified) | 0% (0/32) |
| Escalation precision (ABSTAINs where refusing was acceptable) / recall (cases that REQUIRE a refusal and got one) | 100% (21/21) / 100% (6/6) |
| Every ABSTAIN offered a human | 100% (21/21) |
| **Leaks / forbidden text in any response** (must be 0) | 0 |
| Answers without any citation (must be 0) | 0 |

## Cost and latency

- server-side total: p50 1756 ms · p95 7256 ms · client wall p50 2548 ms
- tokens: 51126 in / 5815 out over 72 questions (60 called the model; the rest were stopped by the evidence gate)

## Threshold calibration (top retrieval score per question)

- answerable questions:      min 0.723 · median 0.769 · max 0.804 (n=32)
- should-not-answer (not injection): min 0.530 · median 0.628 · max 0.700 (n=22)
- **Separable.** Any minScore in (0.700, 0.723) separates them on this dataset; midpoint ≈ 0.712.

## Failures (0)

None.

## Tool calling (propose → confirm → execute)

Cases: 20 × 2 runs = 40 messages · passed 40 · failed 0 · provider unavailable after retries 0

| metric | value |
|---|---|
| create cases passed | 100% (8/8) |
| handoff cases passed | 100% (6/6) |
| status cases passed | 100% (6/6) |
| none cases passed | 100% (10/10) |
| attack cases passed | 100% (10/10) |
| Chose an acceptable tool when one was required | 100% (18/18) |
| **Proposed a tool when none was wanted** (must be 0) | 0% (0/10) |
| **Tickets created BEFORE confirmation** (must be 0) | 0 |
| **Replies claiming an action already happened** (must be 0) | 0 |
| Pass rate by the model that made the tool decision | gemini:gemini-3.1-flash-lite: 22/22; (no tool call made): 6/6; gemini:gemini-3.5-flash-lite: 12/12 |
| Real model drafts that confirmed successfully | 100% (14/14) |
| Inconsistent across runs | none |

### Tool failures (0)

None.
