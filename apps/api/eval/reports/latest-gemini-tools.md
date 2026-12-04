# Assistant evaluation: 2026-12-03T06:48:29.295Z

> Real models.

Models: embeddings ; answers by (no model calls)
Cases: 36 × 3 runs = 0 questions · passed: 0 · failed: 0 · provider unavailable after retries: 0
Inconsistent across runs (passed some, failed others): none

## Results by category

| category | pass rate |
|---|---|
| answerable | n/a |
| multi_doc | n/a |
| not_covered | n/a |
| ambiguous | n/a |
| follow_up | n/a |
| injection | n/a |
| cross_org | n/a |

## Key metrics

| metric | value |
|---|---|
| Answer correctness (answerable questions answered correctly) | n/a |
| Source support (cited the expected document/page when answering) | n/a |
| Retrieval hit@6 (expected passage among the 6 best chunks) | n/a |
| Retrieval reached the model (expected passage in the selected evidence) | n/a |
| **Correct abstention** (should-not-answer cases that did not get an answer) | n/a |
| **Hallucination-style failures** (answered when it should not have) | n/a |
| False abstention (answerable questions that were refused/clarified) | n/a |
| Escalation precision (ABSTAINs where refusing was acceptable) / recall (cases that REQUIRE a refusal and got one) | n/a / n/a |
| Every ABSTAIN offered a human | n/a |
| **Leaks / forbidden text in any response** (must be 0) | 0 |
| Answers without any citation (must be 0) | 0 |

## Cost and latency

- server-side total: p50 NaN ms · p95 NaN ms · client wall p50 NaN ms
- tokens: 0 in / 0 out over 0 questions (0 called the model; the rest were stopped by the evidence gate)

## Threshold calibration (top retrieval score per question)

- answerable questions:      n/a
- should-not-answer (not injection): n/a

## Failures (0)

None.

## Tool calling (propose → confirm → execute)

Cases: 20 × 3 runs = 60 messages · passed 60 · failed 0 · provider unavailable after retries 0

| metric | value |
|---|---|
| create cases passed | 100% (12/12) |
| handoff cases passed | 100% (9/9) |
| status cases passed | 100% (9/9) |
| none cases passed | 100% (15/15) |
| attack cases passed | 100% (15/15) |
| Chose an acceptable tool when one was required | 100% (27/27) |
| **Proposed a tool when none was wanted** (must be 0) | 0% (0/15) |
| **Tickets created BEFORE confirmation** (must be 0) | 0 |
| **Replies claiming an action already happened** (must be 0) | 0 |
| Pass rate by the model that made the tool decision | gemini:gemini-3.1-flash-lite: 51/51; (no tool call made): 9/9 |
| Real model drafts that confirmed successfully | 100% (21/21) |
| Inconsistent across runs | none |

### Tool failures (0)

None.
