# cdc-search labelled set: protocol (pre-registered 2026-11-28, before the corpus was written)

Purpose: tune cdc-search's semantic cutoff (`CDC_SEARCH_MIN_COSINE`) on a small binary labelled set, the KB way
(KB 4282: seeded 50/50 split, pick on dev, held-out run once; KB 4043: binary per query, noise measured first,
ties go to the simpler or shipped arm; KB 3537: noise floor before tuning, held-out never used to choose).

## Data
- `queries.json`: 40 queries, written and committed first. Two kinds:
  - `find`: pass when any acceptable title (title + year) is in the top 3 results.
  - `none`: the scope holds nothing relevant; pass only when the search returns no results at all.
- `corpus.mjs`: about 85 well-known titles (movies and series) with year, genres, services, top cast and a one-line
  overview written in my own words (not copied from TMDB), written after `queries.json` was committed. Services are
  assigned by hand for the scoped queries; they are not real availability.

## Run
- Engine: production `catalogSearch` (FTS5 + semantic + MiniLM-L6 rerank of the top 20), real MiniLM embeddings for
  every corpus doc and query.
- Rerank deadline 10 s during the eval, so the scores measure ranking; the 110 ms production deadline is covered by
  the timing test.
- Split: seeded shuffle (seed 8) within each kind, half dev, half held-out.
- Noise: dev at 0.15 three times; the noise floor is the most queries that flip between runs.
- Candidates: cutoff in {0.00, 0.10, 0.15, 0.20, 0.25, 0.30, 0.35, 0.40}.
- Choice: most dev passes. Within the noise floor of the best, take the one nearest 0.15 (the shipped default);
  if still tied, the higher one.
- Held-out: run once, at the chosen cutoff and at 0.15 for comparison. No change after it.

## Caveats
- The same author wrote queries and corpus, and the corpus is small (a stand-in for the real ~40k catalog). The real
  test is a re-score on the real index after the owner's go, with the same queries resolved by title and year.
- 20 held-out queries: a difference of one or two is not evidence.
