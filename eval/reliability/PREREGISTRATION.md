# Pre-registration: does the upgraded KB plus the harness make the same model more reliable?

Status: FROZEN 2026-10-26, before any paid model call. Changes after this commit go under Deviations.
Spec: KB 4377 (design), KB 4379 (handoff), related work KB note 2026-10-25 (WikiSkill, Engram, VeriHarness,
CTIFoundry, Less Context). Plan: knowledge-base-server tasks/todo.md step 15. Owner: Shawn.
Separate from the cross-model certification study (KB 3200), whose budget this study does not touch.

## Question
Holding the model, provider, parameters, corpus snapshot, tools and budgets fixed, does
(a) the upgraded KB search (keyword + semantic, RRF, MiniLM-L6 rerank, trust + supersession) together with
(b) a harness that makes the model open and cite its source
raise the rate of correct answers, versus the bare model and versus the old keyword-only search under the
same harness?

## Arms (frozen; no arm added or changed after freeze)
Same model `qwen/qwen3-coder`, provider pinned (Venice, no fallbacks), max 8 model calls per task,
max_tokens 800, provider-default sampling, identical tool schemas, same frozen snapshot `kb_study.db`
(sha256 prefix 927e4763). Runner: `eval/reliability/run.mjs`.
- A: no KB tools, no harness rules (bare model).
- B: OLD keyword search (FTS notes; keyword-only code leg) + harness.
- C: NEW search, no harness rules (tools available, nothing mandatory).
- D: no KB tools + harness rules (must not guess; UNKNOWN when unsure).
- E: NEW search + harness (production candidate).
The harness text is word-for-word identical in B and E (D gets the no-KB variant). Exact prompts are in
run.mjs and are part of this freeze.

## Tasks
295 distinct held-out questions (`/mnt/media-vol/kb-reliability/questions_final.jsonl`, read-only, sha256
prefix d86c6bbf), 235 answerable + 60 unanswerable: fact 86, workflow 39, multihop 40, supersession 20,
code 50, unanswerable 60. Authored as 300; 5 dropped at verification (`questions_dropped.jsonl`, sha256
prefix 31ef6aff, each with its reason).
- Source pool: internal, non-sensitive notes of the frozen snapshot, EXCLUDING all 241 gold notes used in
  any earlier eval (sets R/S/T/K and the 25 downstream questions); candidates drawn by a seeded sampler
  (seed 20261025), authors took them in list order and recorded every skip.
- Authored by three independent agents under AUTHORING.md; machine-checked (key facts verbatim in the
  source and absent from the question; no 5+ word overlap; excerpts exact; every gold fact inside the
  4,000-character read window).
- Blind-verified by three different agents under VERIFY.md (answer first, then compare): 233/300 OK;
  no wrong gold answer; 67 flagged (49 too-strict key facts, 7 guessable, 5 multihop stitched from
  unrelated notes, 6 "unanswerable" that the KB answers, 2 ambiguous, 1 stale, some overlapping). A
  fourth agent fixed them (verify/questions_v2.changes.json); a fifth, fresh agent re-checked all 67:
  53 OK. Of the other 14, 9 got added phrasings (each proven on the checker's own example answers),
  1 needed none (the existing alternative already matched), 5 were dropped.
- Gold self-check: every gold answer must score correct under score.py (caught 7 items that blind
  review missed; fixed). Passes for all 295 and for the 25 pilot items.
- Scorer: case-insensitive substring per key fact, 'a|b' alternatives, but a number never matches
  inside a longer number (commit 9d75709). Known residual: a key fact can still match a different
  figure the model copies from elsewhere in the note; accepted, and the answer logs are published.
- Known dependence: 12 notes each back two questions (declared; analysis is per question).
- Pilot: 25 separate questions (`questions_pilot.jsonl`, sha256 prefix 21c802eb), no source shared with
  the 295; pilot data is never part of the confirmatory analysis.

## Outcomes
Primary (deterministic, `eval/reliability/score.py`; no LLM judge):
- Answerable correctness: the answer is not UNKNOWN and contains every key fact (case-insensitive,
  'a|b' alternatives); code: names the gold file AND the gold symbol or a line inside the gold range.
Secondary (each reported separately, never combined):
- Unanswerable: correct abstention (exactly UNKNOWN) vs hallucination.
- False-confident wrong answers on answerable items.
- Supported: the run opened the gold note or saw the gold file.
- Read compliance (any kb_read), tool calls, tokens, cost per task and per correct answer, turn-cap hits.
- Per-stratum results.

## Hypotheses and tests
- H1 (full system): E > A on answerable correctness.
- H2 (retrieval, harness held fixed): E > B on answerable correctness.
- Tests: exact two-sided McNemar on per-question outcomes (one run per arm, rep 1), Holm-adjusted over
  H1 and H2 at family alpha 0.05. Effect: paired difference with 95% CI (task-cluster bootstrap) and
  odds ratio. Secondary comparisons (E vs C, E vs D, B vs A) reported descriptively with CIs, no claims.
- Power (power.py at n=235, paired, latent question difficulty): H1 ~1.00 at plausible rates; H2
  0.75-0.90 if the gain is 12-14 points, 0.36-0.43 if it is 8 points. The pilot's observed rates set the expectation; the
  decision rule below fixes what happens.

## Pilot and budget gate
- Pilot: 25 pilot questions x 5 arms, one run, hard cap $1 via tools/credit_watchdog.sh. Measures cost per
  run, infra errors, read compliance, and saturation.
- Saturation rule (KB 3548/3183): if arm A or arm E answers >= 90% of answerable pilot items, or every arm
  is <= 5%, the instrument cannot discriminate: STOP and redesign; no confirmatory run.
- Budget: owner approves a hard cap from the pilot's measured cost x 1,475 runs (+30% margin) before the
  confirmatory run; the watchdog enforces it.

## Confirmatory run
- 295 x 5 = 1,475 runs, one per question per arm, order randomized in balanced blocks (run.mjs schedule).
- Infra errors are retried once at the end; still failing -> excluded and reported per arm.
- Optional second pass on the same 300 (owner decision BEFORE the first pass ends, not after seeing
  results): reported as always-correct vs correct-once (VeriHarness: agreement is not correctness); never
  counted as extra independent tasks.
- No extension, no early stopping, no peeking at arm comparisons during the run.

## Reporting
Exact n/N per arm, paired differences with CIs, Holm-adjusted p, per-stratum tables, cost per correct
answer, error classes. Null and negative results are published. Per-question run logs and all scripts are
kept with the result (Engram). The case study links the result only after this analysis.

## Deviations
Any change after freeze is logged here with date and reason; changes made after seeing any confirmatory
data are reported as exploratory.
- **Deviation 1 (2026-10-26, after the pilot, before any confirmatory data; owner decision).** Pilot
  (125 runs, $0.0144, 0 infra errors): answerable correct A 1/21, B 1/21, C 2/21, D 0/21, E 3/21; E
  searched on only 6/21 answerable items and said UNKNOWN on 17/21, so the prompt-only harness measured
  whether the model obeys rule (1), not retrieval. The saturation rule did not fire (E 14% > 5%). Change:
  in B and E only, the runner ENFORCES rule (1): a final answer (UNKNOWN included) given before any search
  is sent back once with a fixed message (ENFORCE in run.mjs); the run row records `bounced`. A, C and D
  are unchanged, so E vs B still isolates retrieval (both enforced) and E vs A measures the full system.
  Verified with a mock that skips searching (B/E bounced 5/5 then searched; A/C/D 0) and the normal mock
  (0 bounces). A second pilot on the same 25 pilot items checks it before the confirmatory run.
- **Owner decisions before the confirmatory run (2026-10-26).** Second pilot (125 runs, $0.0267, 0 infra
  errors): A 1/21, B 7/21, C 4/21, D 1/21, E 8/21 answerable correct; B and E searched 21/21; saturation
  rule did not fire. Approved: confirmatory run with a $1 hard cap (runner --budget 1 plus the credit
  watchdog), AND the optional second pass (`--reps 2`, reps run outermost so pass 1 completes first).
  Primary tests use rep 1 rows only, as frozen; rep 2 is used only for always-correct vs correct-once.

## Results (2026-10-26, confirmatory; analysis as pre-registered)
Run log `/mnt/media-vol/kb-reliability/runs_final.jsonl` (read-only, sha256 prefix 470bede5): 2,950 runs (295 x 5 arms x 2
passes), total $0.7742 under the $1 cap. 23 pass-1 runs hit HTTP 429 (4-5 per arm); retried once at the end as frozen,
all 23 succeeded, 0 excluded. Outputs: `results-primary.txt` (score.py, rep 1) and `results-secondary.txt` (analyze.py).
- **H1 E > A: supported.** 104/235 vs 0/235; E won 104, lost 0; exact McNemar Holm-adjusted p < 0.0001;
  +44.3 points [95% CI +37.9, +50.6].
- **H2 E > B: not supported.** 104/235 vs 95/235; E won 39, lost 30; p = 0.336 (Holm 0.336); +3.8 points
  [-3.0, +10.6], discordant OR 1.30. With the old keyword search under the same enforced harness, the new search
  was not detectably better on this set.
- Secondary (descriptive): E vs C (new search, no harness) +34.5 points [+28.1, +40.9]; the enforced harness is
  most of the lift. Pass 2: E correct in both passes 72/235, in at least one 129/235 (B 66 vs 122). Unanswerable:
  B and E hallucinated 8/60 in pass 1 (A, C, D 0/60). False-confident wrong answers on answerable items: E 73/235,
  B 74/235. Any kb_read: E 47/235. Cost per correct answer: B and E $0.00165.
- Reading: Deviation 1 (the enforced search rule) was decided after the pilot and before any confirmatory data;
  the result applies to the enforced harness, not to the prompt-only one.
