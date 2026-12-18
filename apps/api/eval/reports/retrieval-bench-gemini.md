# Retrieval benchmark: vector-only vs hybrid

Embedding model: `gemini:gemini-embedding-2:768`. 229 chunks, 93 questions. Candidates per mode: 20.

## Where the right chunk lands (answerable questions)

| group | n | mode | @1 | @3 | @6 | MRR |
|---|---|---|---|---|---|---|
| identifier | 50 | vector-only |   94% |   96% |   98% | 0.956 |
| identifier | 50 | hybrid: digit words only |  100% |  100% |  100% | 1.000 |
| identifier | 50 | hybrid: digit words + words in <=3 chunks |  100% |  100% |  100% | 1.000 |
| identifier | 50 | hybrid: digit words + words in <=10 chunks |  100% |  100% |  100% | 1.000 |
| paraphrase | 18 | vector-only |  100% |  100% |  100% | 1.000 |
| paraphrase | 18 | hybrid: digit words only |   94% |  100% |  100% | 0.972 |
| paraphrase | 18 | hybrid: digit words + words in <=3 chunks |   83% |  100% |  100% | 0.917 |
| paraphrase | 18 | hybrid: digit words + words in <=10 chunks |   83% |  100% |  100% | 0.917 |
| mixed | 6 | vector-only |  100% |  100% |  100% | 1.000 |
| mixed | 6 | hybrid: digit words only |   83% |  100% |  100% | 0.889 |
| mixed | 6 | hybrid: digit words + words in <=3 chunks |  100% |  100% |  100% | 1.000 |
| mixed | 6 | hybrid: digit words + words in <=10 chunks |  100% |  100% |  100% | 1.000 |
| all | 74 | vector-only |   96% |   97% |   99% | 0.970 |
| all | 74 | hybrid: digit words only |   97% |  100% |  100% | 0.984 |
| all | 74 | hybrid: digit words + words in <=3 chunks |   96% |  100% |  100% | 0.980 |
| all | 74 | hybrid: digit words + words in <=10 chunks |   96% |  100% |  100% | 0.980 |

## What the evidence gate lets through

"Found" = a correct chunk is in the evidence given to the model. "False pass" = an unanswerable question still gets evidence (so the model is asked and must refuse itself).

| retrieval + gate | found (answerable) | found: identifier | found: paraphrase | found: mixed | false pass (unanswerable) |
|---|---|---|---|---|---|
| vector-only, gate as today |   99% |   98% |  100% |  100% | 17 of 19 |
| hybrid: digit words only, gate as today |  100% |  100% |  100% |  100% | 17 of 19 |
| hybrid: digit words only, keyword rescue -0.05, cover>=0.5 |  100% |  100% |  100% |  100% | 17 of 19 |
| hybrid: digit words only, keyword rescue -0.10, cover>=0.5 |  100% |  100% |  100% |  100% | 17 of 19 |
| hybrid: digit words only, keyword rescue -0.10, cover>=0.7 |  100% |  100% |  100% |  100% | 17 of 19 |
| hybrid: digit words only, keyword rescue -0.20, cover>=0.7 |  100% |  100% |  100% |  100% | 17 of 19 |
| hybrid: digit words + words in <=3 chunks, gate as today |  100% |  100% |  100% |  100% | 17 of 19 |
| hybrid: digit words + words in <=3 chunks, keyword rescue -0.05, cover>=0.5 |  100% |  100% |  100% |  100% | 18 of 19 |
| hybrid: digit words + words in <=3 chunks, keyword rescue -0.10, cover>=0.5 |  100% |  100% |  100% |  100% | 18 of 19 |
| hybrid: digit words + words in <=3 chunks, keyword rescue -0.10, cover>=0.7 |  100% |  100% |  100% |  100% | 18 of 19 |
| hybrid: digit words + words in <=3 chunks, keyword rescue -0.20, cover>=0.7 |  100% |  100% |  100% |  100% | 18 of 19 |
| hybrid: digit words + words in <=10 chunks, gate as today |  100% |  100% |  100% |  100% | 17 of 19 |
| hybrid: digit words + words in <=10 chunks, keyword rescue -0.05, cover>=0.5 |  100% |  100% |  100% |  100% | 18 of 19 |
| hybrid: digit words + words in <=10 chunks, keyword rescue -0.10, cover>=0.5 |  100% |  100% |  100% |  100% | 18 of 19 |
| hybrid: digit words + words in <=10 chunks, keyword rescue -0.10, cover>=0.7 |  100% |  100% |  100% |  100% | 18 of 19 |
| hybrid: digit words + words in <=10 chunks, keyword rescue -0.20, cover>=0.7 |  100% |  100% |  100% |  100% | 18 of 19 |

## Questions where the two modes differ (rank of the right chunk, vector -> hybrid, digit words only)

- `Is HX-3302 still sold?` [identifier]: #4 -> #1
- `What does part ZP-5500 do?` [identifier]: #19 -> #1
- `LM-9001` [identifier]: #2 -> #1
- `my order has not moved for 5 days` [paraphrase]: #1 -> #2
- `Can the Hub H1 do Matter?` [mixed]: #1 -> #3

## Cosine scores of the right chunk (answerable) vs the best chunk (unanswerable), real distribution

- identifier: right chunk 0.687 to 0.862
- paraphrase: right chunk 0.710 to 0.818
- mixed: right chunk 0.764 to 0.824
- unanswerable: best chunk 0.541 to 0.787

## How to read this

- The corpus is synthetic (fictional company, 229 chunks of which 180 are generated look-alike error codes and part numbers), so the absolute numbers are not a forecast for your documents; the comparison between modes is the point.
- Earlier variants were tried and dropped: letting every matching word count (paraphrase first-place accuracy fell from 100% to 58-75%), trusting words found in few chunks (paraphrases fell to 75%), and lowering the evidence threshold for keyword matches (more unanswerable questions got evidence, no gain).
- Re-run: `BENCH_CACHE=/tmp/bench-cache.json BENCH_OUT=eval/reports/retrieval-bench.md npx tsx --env-file=../../.env eval/retrieval-bench.ts` from apps/api (test database only; needs GEMINI_API_KEY for real numbers).
