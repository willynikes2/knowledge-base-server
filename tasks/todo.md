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
- [ ] 9. DOWNSTREAM EVAL (pre-registered 2026-10-24, before any data; owner: "it will help our evals, tuning and smaller models; they get fixes in their searches"):
  - Tasks: 20-30 past bugs that each have a recorded KB fix (mistake ledger + `fix` notes), frozen before the run; KB snapshot taken before the bug's fix date is NOT used (the fix must be findable).
  - Model: one small model (the qwen3 harness-lift setup), same harness, same --max-turns; only the KB search differs: OLD (A0 FTS) vs NEW (shipped winner).
  - Binary per task: (1) right fix note in the model's KB results; (2) model applied that fix; (3) task tests pass. Report each separately, never a composite.
  - Noise: 3 reps per arm; paired exact test on (3). Extension rule: none; one run of 3 reps, then report.
  - Ship nothing on this; it measures whether the retrieval gain reaches small-model task success.
- [ ] 10. Live check after install: re-harvest real agent kb_search -> kb_read pairs from transcripts for 2 weeks after deploy; compare rank of the opened doc and wrong-doc reads vs the pre-install harvest (harvest.json, 2026-10-24).
