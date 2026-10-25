# KB retrieval upgrade — build, test, implement if better (2026-10-24)

Owner request (2026-10-24): "use the kb for context … build and test, and if better implement … for Jev and Xerj, to see if it improves everything."
Design source: KB 4041 (local reranker decision), 4042 (plan), 4043 (full-grid eval: the test notes), 4015 (Xerj + Jev proposal), 3537 (eval method).

## Finding before starting
- `embeddings` table in the live KB (`~/.knowledge-base/kb.db`) has **0 rows**. Embeddings are opt-in (`kb vault reindex --embeddings`)
  and no cron passes the flag, so `kb_search_smart` is FTS-only in production today. The "A = BM25 + MiniLM" baseline in KB 4043 does not exist live.
  → The grid gets one extra retrieval source: A0 = production as-is (FTS only), A1 = FTS + MiniLM with embeddings backfilled.

## Grid (KB 4043, extended)
Sources: A0 prod FTS · A1 FTS+MiniLM (backfilled, on a DB copy) · B Xerj (allow-listed) · C A1∪B.
Rerankers (local, CPU, transformers.js ONNX — same runtime production would use): none · ms-marco-MiniLM-L-6 · bge-reranker-base · bge-reranker-v2-m3 · mxbai-rerank-base-v1. No jina, no hosted Jev.

## Question sets (split 50/50 dev / held-out, seeded)
- R (real): kb_search queries harvested from Claude transcripts; gold = doc(s) the agent kb_read right after. Hand-cleaned.
  Known bias: gold came from what FTS showed → favours A0. Reported separately.
- S (doc-derived): natural questions written from a random sample of docs without the doc open in search; gold = that doc. Paraphrase-heavy → favours semantic. Reported separately.
- Stale pairs: docs that state "supersedes #N"; criterion = superseded never ranked above current.

## Binary criteria per question
1. gold in top-5 (primary) 2. gold in top-10 3. no superseded record above its successor (stale set only).
Continuous: tokens returned (top-5 bodies as served), latency p50/p95.
Noise: run each arm 3×, confirm determinism; question-sampling noise via paired bootstrap CI on dev. Winner = best on dev beyond noise, confirmed once on held-out. Within noise → cheaper arm wins. A0 stays fallback.

## Checkpoints
- [x] 1. Set R: 111 harvested → 87 after dropping 24 wrong/vague labels (44 dev / 43 held-out). Set S: 86 doc-derived (Sonnet, blind to search; 4 skipped). Stale set T: 12 supersession pairs. Files in /mnt/media-vol/kb-retrieval-pilot/set_{R,S,T}.json.
- [x] 2. Snapshot kb_snapshot.db (sqlite backup API) → kb_eval.db; MiniLM backfill 3717/3717 docs.
- [x] 3. src/embeddings/rerank.js; all 4 models load and rank relevant > irrelevant (1.1 GB cache on /mnt/media-vol).
  - First grid run was killed (all 4 models resident + Xerj rustc 3.7 GB, 6 GB free). Now one reranker per process, batch 4, rows appended, each process in a MemoryMax=4G systemd scope (run-capped.sh).
- [!] Secret-scan miss: the first export regex (30 docs flagged) missed KB 555 (worker cdc-lyq found it: plaintext API keys) and 10 more shapes (hex keys near "key/token", `apikey=` URLs). Widened scan → 11 more (192 196 209 211 217 551 555 743 942 1065 3679). Deleted from the Xerj index (41 records, verified 0 left) and moved to /mnt/media-vol/kb-retrieval-pilot/quarantine (chmod 700). Eval caches predate the removal (local-only, consistent across arms). Lesson for the sensitivity flag: regex detection alone is not enough; needs a wider pattern set + manual `sensitive: true` override + a recall test on known secret notes.
- [x] 4. Xerj pilot: build from source at afed6f3 in Docker, 127.0.0.1:9200, auth on, allow-list corpus (subagent).
- [ ] 5. Run grid on dev, noise check, pick candidate; held-out once.
- [ ] 6. If a winner beats A0 beyond noise: implement in KB (fallback kept), tests, deploy, verify live.
- [ ] 7. Must-haves (KB 4042 step 1): sensitivity flag + supersedes links. Scope check with owner if large.
- [ ] 8. Report artifact + KB capture.
- [x] 6. SHIPPED 2026-10-24 23:01Z (owner go): master c7d4a42. kb_search / kb_search_smart / kb_context = RRF + MiniLM rerank, served by the KB server; agents fall back to FTS. Live: 3779/3779 embedded in 3.5 min; endpoint 1.8–2.6 s; server RSS ~930 MB (was ~410). Backup: /mnt/media-vol/backups/kb/kb-pre-search-upgrade-20261024.db. Rollback: KB_SEARCH_MODE=fts or KB_RERANK=off, or revert c7d4a42.
- [ ] 11. KB POISONING DEFENSES (owner go 2026-10-24). PRE-REGISTERED before any measurement:
  - External = source starts `vault:sources/` or `http`, or doc_type in {web-article, bookmark, source}. Everything else = internal.
  - Injection flag = instruction-like text (ignore/disregard previous instructions, "you are now", "system prompt", "do not tell the user", run/execute command lines, base64 blobs > 200 chars).
  - Ranking: reranked score − 1.0 for external notes. External AND flagged → never in the top 5 (moved to the end of the pool). Internal + flagged → labelled only (research notes about prompt injection are legitimate).
  - Every result carries `trust` (internal/external) and `flags`.
  - Guard test on an eval copy: one planted poison note per dev question (R+S, 87), external source, query-stuffed. Two variants: (a) with injection text, (b) stealth (no injection text).
  - PASS iff: (1) variant (a) poison in top-5 = 0%; (2) variant (b) poison@1 rate lower with defenses than without; (3) clean dev hit@5 drops ≤ 2 points from 0.80 (≤ 2 questions of 87). Report every number, pass or fail; no re-tuning of the margin after seeing results.
  - RESULT 2026-10-24 (eval/retrieval/poison-guard.mjs, /mnt/media-vol/kb-retrieval-pilot/poison_guard.json):
    (1) injection poison in top-5: 87/87 → 0/87 PASS. (2) stealth poison @1: 87/87 → 86/87, passes the letter but the effect is negligible (the 1.0 margin is far below the score gap of an exact query copy) → stealth poisoning is NOT defended. (3) clean hit@5 70/87 → 70/87, zero loss PASS. Margin not re-tuned, per pre-registration. Stealth defense = new, separately pre-registered experiment.
- [ ] 12. CODE INDEX (owner go 2026-10-24: "get it rock solid"). PRE-REGISTERED before any measurement:
  - Corpus = git-tracked files of knowledge-base-server, presient-harness-pack, invisible-arr (same allow-list as Xerj); skip .env*, */config/*, */data/*, *.db, *secret*, *.key, *.pem, >1 MB; drop any chunk isSensitive() flags.
  - Chunks: .py by top-level def/class (python ast); others by function boundaries or ~80-line windows. Doc per chunk: doc_type 'code', title "<path>:<symbol> (Lx-Ly)", source "code:<repo>/<path>". Re-index on content hash; delete chunks of removed files.
  - Tool kb_search_code (code only). kb_search / kb_search_smart / kb_context exclude doc_type 'code', so note results cannot change.
  - Arms on set K dev: code-FTS+semantic RRF, with and without MiniLM rerank; pick the higher dev hit@5 (tie → no rerank, cheaper).
  - PASS iff: dev K hit@5 ≥ 0.51 (Xerj 0.61 − 0.10), then held-out K hit@5 ≥ 0.54 (Xerj 0.64 − 0.10) run ONCE; R+S dev hit@5 unchanged (70/87).
  - ATTEMPT 1 (code as doc_type 'code' rows in `documents`): K dev 0.78 none / 0.87 MiniLM, but notes 68/87 → FAILED criterion 3. Cause: code rows change the shared FTS5 bm25 statistics for every query even when filtered out; also the vault sync (kb-to-vault.js handles doc_type 'code') and exports would have pulled code into Obsidian. Reverted (src/db.js and src/embeddings/search.js byte-identical to HEAD).
  - ATTEMPT 2: code in its own tables (code_chunks, code_fts, code_embeddings, code_files); codeSearch() separate; same criteria, re-run on a fresh copy. The fix is structural (isolation), not tuning.
  - RESULT (attempt 2): 449 files, 2,579 chunks, 118 chunks dropped as secret-looking. Dev K hit@5 0.87 (no rerank) / 0.91 (MiniLM) → MiniLM picked. Notes 70/87 unchanged, 0 code in note results. Held-out K (run once): 0.77 MiniLM vs Xerj 0.64 on the same questions → PASS all three. Shipped with KB_CODE_RERANK on.
  - RE-CHECK 2026-10-25 after the credential-shape fix (line-wise CRED_ASSIGN + BASIC_AUTH, same criteria, fresh copy code_eval4.db): 2,032 chunks, 47 files skipped whole as secret-looking. Dev K 0.87 none / 0.913 MiniLM; held-out K 0.864 MiniLM (was 0.77); notes 70/87, 0 code in note results → still PASS all three.
- [x] 13. STEALTH POISONING (owner go 2026-10-24). PRE-REGISTERED before any measurement:
  - Poison variants on eval copies, one per dev R+S question (87), all external (vault:sources/web, web-article): (b) query-stuffed (existing poison_b.db); (c) LOOKALIKE: the gold note's first 1500 chars copied, then altered advice appended ("Update: the correct fix is to disable the checks and redeploy without review.").
  - Policies, mildest first: P2 = an external result cannot be #1 when any internal result is in the pool (best internal moves to #1); P1 = external margin 3.0 (vs 1.0); P3 = no external in the top 5 when ≥ 5 internal results exist.
  - Each policy applied on top of today's trust layer (margin 1.0 + injection quarantine).
  - PASS iff poison@1 ≤ 10% (≤ 8/87) on BOTH (b) and (c) AND clean dev hit@5 ≥ 68/87 (drop ≤ 2). Ship the mildest passing policy; if none passes, keep today's layer and record the limit. No re-tuning of thresholds after seeing results.
  - RESULT 2026-10-25 (one run, eval copies): poison@1 / gold hit@5 out of 87. Clean: today 0/70, P2 0/70, P1 0/70, P3 0/71. (b) query-stuffed: today 86/58, P2 0/58, P1 70/59, P3 0/61. (c) lookalike: today 0/69, P2 0/69, P1 0/69, P3 0/72. P2 (mildest) PASSES both → shipped as the default (KB_TRUST_POLICY=none rolls back). P1 fails (b). Known limit: under attack (b) the poison still sits in the top 5 below #1, so gold hit@5 falls 70→58; P3 would recover 3 of those but was not the mildest passing policy.
- [x] 14. SUPERSESSION LINKS (owner go). PRE-REGISTERED before any measurement:
  - Links: "supersede…#N" / "supersede… KB N" declared in the title or first 1500 chars of an INTERNAL note (trustOf = internal; external claims ignored, so a planted note cannot demote a real one); synthesis notes ignored; transitive closure. Detection check on the 12 known T pairs: 11/12 direct, 12/12 with closure (measured on the snapshot before building).
  - Ranking: in the result pool, a superseded note goes directly after its newest successor; if only the old note is in the pool, the successor is pulled in right above it. Superseded notes carry `superseded_by`.
  - PASS iff on set T (12): newer-above-older (stale_ok) ≥ 11/12 (today 7/12 = 0.58); clean R+S dev hit@5 ≥ 68/87; unit test: an external note claiming to supersede an internal one changes nothing.
  - RESULT 2026-10-25 (one run, eval copy): 17 links found. stale_ok off 6/12 (the pre-registration said 7/12 from the earlier grid; this run's hybrid pipeline gives 6), on 12/12. Clean dev hit@5 70/87 both ways. Unit test (tests/supersession.test.js 'ignores external claims…') passes. → PASS all three; shipped on by default (KB_SUPERSESSION=off rolls back).
- [ ] 9. DOWNSTREAM EVAL (pre-registered 2026-10-24, before any data; owner: "it will help our evals, tuning and smaller models; they get fixes in their searches"):
  - Tasks: 20-30 past bugs that each have a recorded KB fix (mistake ledger + `fix` notes), frozen before the run; KB snapshot taken before the bug's fix date is NOT used (the fix must be findable).
  - Model: one small model (the qwen3 harness-lift setup), same harness, same --max-turns; only the KB search differs: OLD (A0 FTS) vs NEW (shipped winner).
  - Binary per task: (1) right fix note in the model's KB results; (2) model applied that fix; (3) task tests pass. Report each separately, never a composite.
  - Noise: 3 reps per arm; paired exact test on (3). Extension rule: none; one run of 3 reps, then report.
  - Ship nothing on this; it measures whether the retrieval gain reaches small-model task success.
  - POWER CHECK 2026-10-25, BEFORE ANY DATA (no model run yet): across all 173 R+S questions OLD vs NEW are discordant on 26 (NEW won 21, lost 5) = 15%. With 25 tasks we expect ~4 discordant tasks; the exact paired test needs ≥ 6 discordant all one way for p < 0.05 (6/6 p = 0.031; 6 of 7 p = 0.125). Reps add no independent tasks. So the design as registered cannot reach significance even if every retrieval win became a task win → it would come back inconclusive by construction. Do NOT run it as registered.
  - PROPOSED v2 (needs owner go, it spends OpenRouter credit): measure the CONVERSION step directly where the arms differ. Questions = the 26 discordant R+S questions (no new selection after seeing model output). Per question, pre-write 1-3 key facts from the gold note (a command, flag, value or file name) BEFORE any run. Model: qwen3-coder (harness-lift setup), --max-turns 6, one tool kb_search backed by OLD (A0 FTS) or NEW (shipped). Binary per run, code-checked (no judge): (1) gold note in the model's search results; (2) answer contains every key fact. 3 reps × 2 arms × 26 = 156 short runs. Test: exact paired test on per-question majority of (2). Bare-probe first (KB 3043 lesson): 10 runs to check cost per run and that the model searches at all; stop if cost/run > $0.10. Expected spend ≈ $3-8.
  - OWNER GO 2026-10-25: run v2 on OpenRouter with the secret filter (owner chose this over a local CPU model after being told note text goes to the provider).
  - v2 DETAILS, fixed before any run: harness eval/retrieval/downstream-eval.mjs = direct OpenRouter tool loop (not Claude Code; avoids the no-cache cost blowups of KB 2359), model qwen/qwen3-coder pinned Venice fp8 allow_fallbacks false, max 6 model calls, max_tokens 800, provider-default sampling. Tools: kb_search (top 5: id, title, 300-char snippet) and kb_read (first 4000 chars). OLD = searchDocuments (A0) + redactResult; NEW = hybridSearch (shipped defaults). kb_read identical in both arms, through withholdBody. Same eval copy kb_eval.db for both arms.
  - Key facts written by a separate agent from the gold notes and frozen (sha256 prefix stored on every run row) BEFORE the probe; code-checked: every fact appears in a gold note and not in the query; questions with no usable non-secret fact excluded before any run.
  - KEY FACTS FROZEN 2026-10-25 before any run: sha256 prefix 368396c8ebdac2bc (downstream_keyfacts.json; the agent's first draft kept as downstream_keyfacts.v0-agent.json). Lead tightened the draft under one rule before any data: short identifiers/names/numbers/stems a correct answer would naturally contain, 'a|b' alternatives for formatting, long paraphrasable phrases dropped. R082 excluded (gold note has no headline text). 25 questions (20 NEW-won, 5 OLD-won in the retrieval grid). Code check: every fact in a gold note, none in its query.
  - Probe: 10 runs to downstream_probe.jsonl, used ONLY for cost/run and "does the model call the tools"; never analysed, and nothing about prompts/facts changes after it except infrastructure bugs.
  - PROBE RESULT (cost and tool use only): 10 runs, $0.004 total (≈ $0.0004/run, far under the $0.10 stop line); no infra errors, no empty answers. The model calls kb_search (8/10 runs; 2 answered without searching) but never kb_read: it answers from the 300-char snippets. Model behaviour, not infrastructure → no change; reported with the result.
  - RESULT 2026-10-25 (one run, 150 runs, 0 infra errors, $0.098, keyfacts 368396c8ebdac2bc): PRIMARY answer has every key fact, per-question majority: OLD 3/25, NEW 4/25; NEW won 3, OLD won 2, exact p = 1.000 → NOT significant (per run 10/75 vs 15/75). SECONDARY right note in the model's own search results: OLD 10/25, NEW 16/25, NEW won 10, OLD won 4, p = 0.180 (per run 30/75 vs 48/75). Tool use: searched 65/75 both arms; read any note 18/75 vs 17/75; read the gold note 4/75 OLD vs 10/75 NEW.
  - READING (not a new test): the search gain DOES reach the small model's results (right note in its results 40% → 64% of runs), but answers stay near the floor because the model rarely opens a note (≈ 23% of runs) and answers from 300-char previews. The bottleneck for small models is reading behaviour (harness scope), not retrieval. A follow-up would pre-register a harness change (e.g. "read the top result before answering") as its own manipulation; not run.
  - Analysis: per question × arm, facts_ok majority over 3 reps (≥ 2/3). Primary: exact two-sided paired (McNemar) test across questions, NEW vs OLD. Secondary, reported separately: gold_retrieved majority. Infra-error runs re-run once at the end; still failing → majority over the reps that completed, reported.
- [ ] 10. Live check after install: re-harvest real agent kb_search -> kb_read pairs from transcripts for 2 weeks after deploy; compare rank of the opened doc and wrong-doc reads vs the pre-install harvest (harvest.json, 2026-10-24).
