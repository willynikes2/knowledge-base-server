# cdc-search labelled set: results (2026-11-28)

Protocol: PROTOCOL.md (pre-registered; queries committed before the corpus). Corpus 98 titles (82 movies, 16
series), 40 queries (30 find, 10 none), seeded 50/50 split (seed 8). Production engine with real MiniLM embedder and
reranker; rerank deadline 10 s for the eval.

## Dev (20 queries)
Noise: 0 queries flipped over 3 runs at 0.15.

| cutoff | pass | find | none |
|---|---|---|---|
| 0.00 | 15/20 | 15/15 | 0/5 |
| 0.10 | 15/20 | 15/15 | 0/5 |
| 0.15 (shipped) | 15/20 | 15/15 | 0/5 |
| 0.20 | 15/20 | 15/15 | 0/5 |
| 0.25 | 20/20 | 15/15 | 5/5 |
| 0.30 | 20/20 | 15/15 | 5/5 |
| 0.35 | 20/20 | 15/15 | 5/5 |
| 0.40 | 20/20 | 15/15 | 5/5 |

Choice by the pre-registered rule (best on dev; nearest 0.15 among ties): **0.25**, now the default.

## Held-out (20 queries, run once)
| cutoff | pass | find | none |
|---|---|---|---|
| 0.25 (choice) | 14/20 | 12/15 | 2/5 |
| 0.15 (shipped) | 12/20 | 12/15 | 0/5 |

A difference of 2 on 20 is not evidence on its own. Across both splits, 0.25 loses no find query (27/30 either way)
and empty-scope queries go from 0/10 to 7/10.

## Held-out failures (recorded, not tuned on)
- f02 `godfahter` (typo): no result at 0.25, junk at 0.15. Neither leg tolerates this typo (FTS has no fuzzy match;
  MiniLM doesn't bridge it). f03 `jurasic park` passed. Typo tolerance needs its own change (e.g. a trigram title
  index) and a fresh dev set.
- f05 `tom hanks stuck in space`: other space films outrank Apollo 13. Cast is embedded but not in the rerank passage,
  so the cross-encoder can't see "Tom Hanks". Candidate fix: cast in the passage; needs a fresh dev set.
- f16 `time travel in a car`: Back to the Future not in the top 3 (Speed, The Terminator first).
- n02/n03/n05: weak neighbours still clear 0.25 (Disney cartoons for `zombie`, Alien for `dinosaurs`, sea films for
  `submarine`).

## Next
Re-score these queries on the real index (resolved by title and year) after the owner's go. Any new change (typos,
cast in the passage) needs new dev queries; this held-out set is spent.
