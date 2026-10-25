# Codebase Map
> Auto-generated. Do NOT edit manually. Regenerate with: `node bin/generate-codemap.js`
> Generated: 2026-10-24

## Quick Stats
- **Files:** 136
- **Total lines:** 15,721

## Architecture Overview
```
src/
  mcp.js          ← MCP server (16 tools: search, write, capture, classify, safety)
  db.js            ← SQLite + FTS5 (documents, vault_files, embeddings tables)
  server.js        ← Express dashboard server
  vault/           ← Obsidian vault indexer + parser
  capture/         ← YouTube, web, X bookmarks, terminal session capture
  classify/        ← AI auto-classification + summarization (uses claude CLI)
  embeddings/      ← Local embeddings (HuggingFace) + hybrid search
  promotion/       ← Knowledge promotion pipeline (prompts + promoter)
  synthesis/       ← Weekly review / cross-source synthesis
  safety/          ← Destructive action review (KB-aware)
  sync/            ← KB ↔ vault bidirectional sync
bin/
  kb.js            ← CLI entry point (start, search, classify, summarize, etc.)
  cron-capture.sh  ← Daily automated capture + classify
  post-sync.sh     ← Post-sync reindex trigger
```

## Root/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| kb-server-install.sh | 72 | - | !/bin/bash |

## bin/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| bus-inbox.js | 10 | - | !/usr/bin/env node |
| bus-send.js | 10 | - | !/usr/bin/env node |
| bus-wait.js | 10 | - | !/usr/bin/env node |
| cron-capture.sh | 29 | - | !/bin/bash |
| generate-codemap.js | 155 | - | Generates a token-efficient codebase map for AI agents |
| init-vault.sh | 36 | - | !/bin/bash |
| kb.js | 146 | - | bin/kb.js — CLI entry point |
| post-sync.sh | 31 | - | !/bin/bash |
| weekly-synthesis.js | 22 | - | Weekly synthesis job — run via cron or manually |
| weekly-synthesis.sh | 9 | - | !/bin/bash |

## eval/retrieval/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| analyze.py | 79 | - | - |
| backfill-embeddings.mjs | 32 | - | Backfill MiniLM embeddings into an EVAL COPY of the KB database (never the live  |
| grid2.mjs | 170 | - | KB retrieval grid v2: score each unique (question, candidate) pair ONCE per rera |
| poison-guard.mjs | 81 | - | Pre-registered KB-poisoning guard test (tasks/todo.md step 11). Runs on EVAL COP |
| report.py | 242 | - | - |
| rss-probe.mjs | 14 | - | Measure resident memory of the query embedder + MiniLM reranker in one process. |
| run-capped.sh | 16 | - | !/bin/bash |
| run-grid.mjs | 140 | - | KB retrieval grid (KB 4043): retrieval source × local reranker, on labelled ques |
| score-capped.sh | 17 | - | !/bin/bash |
| smoke-rerank.mjs | 19 | - | Smoke test: load each local reranker and score one relevant + one irrelevant pas |
| smoke-tools.mjs | 26 | - | Smoke test: call the real kb_search / kb_search_smart / kb_context handlers in " |

## src/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| auth-oauth.js | 156 | BASE_URL, MCP_RESOURCE, MCP_SCOPES, auth, migrateAuthSchema... | src/auth-oauth.js — Better Auth OAuth 2.1 provider for MCP clients |
| auth.js | 149 | hasPassword, setPassword, checkPassword, promptPassword, createSession... | - |
| db.js | 351 | setDbForTesting, insertDocument, updateDocument, deleteDocument, searchDocuments... | Common English stop words to filter from search queries |
| export.js | 168 | exportDocs | src/export.js — core export logic (Ship 1 + 1b) |
| ingest.js | 146 | ingestFile, ingestDirectory, ingestText | - |
| mcp-http.js | 154 | createMcpServer, mcpHttpHandler, mcpGetHandler | Every tool needs an OAuth token. ChatGPT reads securitySchemes to offer sign-in |
| mcp.js | 35 | start | Allow direct execution |
| paths.js | 20 | KB_DIR, FILES_DIR, DB_PATH, CONFIG_PATH, PID_PATH... | Load .env from KB_DIR — the canonical config location. |
| restore.js | 377 | loadManifest, preflight, restoreFromBundle | src/restore.js — restore from bundle (Ship 1: preflight + round-trip) |
| safe-path.js | 33 | resolveUnder | src/safe-path.js — resolve a path under a root, refusing escapes via ".." or sym |
| sensitivity.js | 24 | isSensitive | Notes that hold credentials. Their bodies never go to a model (KB 4041 D1: autom |
| server.js | 220 | start | - |
| tools.js | 720 | getToolDefinitions, getHttpToolDefinitions | Non-public ranges. BlockList also matches IPv4-mapped IPv6 (::ffff:a.b.c.d) |
| trust.js | 52 | trustOf, injectionFlags, EXTERNAL_MARGIN, applyTrust | Poisoning defenses for search (pre-registered in tasks/todo.md step 11). |
| vision.js | 123 | extractFromImage | Tesseract caches its language model in the cwd by default; keep it with the KB d |

## src/bus/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| cli.js | 73 | runBusSendCli, runBusInboxCli, runBusWaitCli | - |
| config.js | 33 | getBusHome, getBusDbPath, getBusRetentionMessages, getBusPollMs, getBusResourceLimit... | - |
| db.js | 47 | getBusDb, closeBusDb | - |
| notifier.js | 80 | diffBusChannelUris, startBusPushNotifier | - |
| resources.js | 39 | busChannelUri, registerBusResources | - |
| service.js | 182 | onBusMessage, sendBusMessage, getMessageById, getBusInbox, waitForBusInbox... | - |
| tools.js | 69 | getBusToolDefinitions | - |

## src/capture/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| terminal.js | 91 | redact, captureSession, captureFix | - |
| web.js | 38 | captureWeb | - |
| x-bookmarks.js | 66 | parseXBookmarks, captureXBookmarks | - |
| youtube.js | 40 | captureYouTube | - |

## src/classify/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| classifier.js | 104 | classifyNote, classifyBatch | - |
| processor.js | 100 | processNewClippings | - |
| summarizer.js | 118 | summarizeNote, summarizeUnsummarized | - |

## src/cli/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| auth-cli.js | 62 | authCmd | src/cli/auth-cli.js — manage accounts that can approve OAuth (MCP) clients |
| export-cli.js | 116 | exportCmd | src/cli/export-cli.js — kb export command handler |
| ingest-cli.js | 48 | ingest | - |
| mcp-register.js | 63 | SUPPORTED_AGENTS, KB_MCP_SERVER_NAME, KB_ENTRYPOINT_PATH, KB_MCP_SERVER_CONFIG, getAgentConfigPath... | - |
| mistakes-cli.js | 128 | MISTAKES_USAGE, PATTERNS_USAGE, mistakesCmd, patternsCmd | src/cli/mistakes-cli.js — `kb mistakes …` and `kb patterns …` |
| read-cli.js | 54 | read | - |
| register.js | 17 | register | - |
| restore-cli.js | 58 | restoreCmd | src/cli/restore-cli.js — kb restore command handler |
| search-cli.js | 26 | search | - |
| setup.js | 562 | setup | --------------------------------------------------------------------------- |
| status.js | 38 | status | - |
| stop.js | 25 | stop | - |
| token-compare.js | 223 | tokenCompare | - |
| vault-cli.js | 18 | vaultReindex | - |

## src/embeddings/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| backfill.js | 57 | embedMissing, startEmbeddingLoop | Keep one embedding per document current: embed documents that have none, or were |
| embed.js | 57 | generateEmbedding, embeddingToBuffer, bufferToEmbedding, cosineSimilarity | Convert Float32Array to Buffer for SQLite BLOB storage (3x smaller than JSON) |
| rerank.js | 64 | RERANKERS, scorePairs, rerank | Local cross-encoder reranking (KB 4041: no hosted reranker, CPU-only, never sees |
| search.js | 172 | semanticSearch, rrfFuse, passageFor, hybridSearch, setLocalSearch... | Retrieval measured in the 2026-10-24 grid (KB "KB retrieval upgrade eval RESULT" |

## src/export/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| filter.js | 214 | GENERAL_INFRA_TAGS, normalizeFilter, filterToSQL, queryByFilter | src/export/filter.js — filter DSL → SQL query builder (Ship 1b) |
| manifest.js | 121 | MANIFEST_VERSION, sha256File, sha256String, buildManifest, generateReadme... | src/export/manifest.js — v1 manifest writer + README generator |
| tags.js | 53 | normalizeTag, normalizeTags, tagsMatchAll, tagsMatchAny | src/export/tags.js — shared tag-normalization helper |

## src/middleware/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| api-key.js | 59 | serviceForKey, createApiKeyMiddleware | src/middleware/api-key.js |
| brain-auth.js | 51 | createBrainAuth | src/middleware/brain-auth.js |

## src/mistakes/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| approval.js | 142 | approvalMapPath, fingerprint, buildApprovalPage, writeApprovalPage, parseReply... | src/mistakes/approval.js — the page the operator reads to approve drafts, and th |
| delivery.js | 57 | MAX_PATTERNS, MIN_SCORE, deliveriesPath, readDeliveries, tokens... | src/mistakes/delivery.js — hand an agent the few approved patterns that match it |
| draft.js | 130 | MAX_SENT, MIN_TASKS, unassignedMistakes, groupKey, buildPrompt... | src/mistakes/draft.js — propose patterns from mistakes that repeat. A model sugg |
| import-sdd.js | 116 | ledgerDirs, findingsInBrief, fixCommit, parseSddLedger, commitEvidence... | src/mistakes/import-sdd.js — import the review findings of a subagent build from |
| import-seed.js | 48 | seedRecord, importSeed | src/mistakes/import-seed.js — import the October 2026 catalogue of mined mistake |
| metrics.js | 53 | RUN_SOURCES, runsPath, validateRun, recordRun, oneShotSeries | src/mistakes/metrics.js — one row per run and model: how many tasks passed their |
| mirror.js | 30 | mistakeDocument, mirrorMistake | src/mistakes/mirror.js — copy a ledger record into the KB as a searchable docume |
| patterns.js | 150 | STATUSES, GROUPS, MAX_RULE_WORDS, STALE_DAYS, vaultPath... | src/mistakes/patterns.js — patterns (the wiki layer): one vault note per pattern |
| redact.js | 39 | MAX_REDACT_INPUT, redactSecrets | src/mistakes/redact.js — remove secrets from text before it is kept in the ledge |
| store.js | 165 | SOURCES, MAX_DIFF_BYTES, mistakesHome, ledgerPath, ulid... | src/mistakes/store.js — the append-only mistake ledger (raw layer). |
| summary.js | 18 | learningSummary | src/mistakes/summary.js — the numbers shown by `kb mistakes stats`, the API and  |
| tools.js | 54 | getMistakeToolDefinitions | src/mistakes/tools.js — MCP tools: record a mistake by hand, and fetch the known |

## src/promotion/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| promoter.js | 93 | promoteNote | Promotion destinations by classification |
| prompts.js | 30 | CLASSIFY_PROMPT, PROMOTE_PROMPT | - |

## src/public/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| app.js | 406 | - | State |

## src/routes/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| api.js | 206 | default | All API routes require auth |
| mistakes-v1.js | 55 | default | src/routes/mistakes-v1.js — /api/v1 routes for the mistake ledger. The swarm wri |
| openapi.js | 11 | default | - |
| session-routes.js | 23 | default | - |
| v1.js | 519 | default | src/routes/v1.js |

## src/safety/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| review.js | 136 | reviewDestructiveAction, multiModelReview | Multi-model review: ask all 3, take the most conservative answer |

## src/sync/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| kb-to-vault.js | 281 | - | KB-to-Vault Sync  Exports all KB documents that don't have corresponding vault f |

## src/synthesis/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| weekly-review.js | 82 | getRecentNotes, generateSynthesisPrompt, writeSynthesisNote | - |

## src/utils/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| frontmatter.js | 48 | formatYamlTags, readNote, writeNote | src/utils/frontmatter.js |

## src/vault/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| indexer.js | 251 | scanVault, isUnsearchablePattern, indexVault | - |
| parser.js | 81 | parseVaultNote | Map folder prefixes to note types |

## tests/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| api-key.test.js | 72 | - | tests/api-key.test.js |
| auth-bypass.test.js | 93 | - | tests/auth-bypass.test.js |
| auth-migrate.test.js | 96 | - | tests/auth-migrate.test.js — upgrading an auth.db created by the pre-1.7 |
| auth-oauth.test.js | 129 | - | tests/auth-oauth.test.js — OAuth provider: who can get a token, and what it gran |
| bus.test.js | 195 | - | - |
| db.test.js | 60 | - | - |
| export.test.js | 190 | - | tests/export.test.js — unit tests for export helpers |
| frontmatter-safe.test.js | 65 | - | tests/frontmatter-safe.test.js |
| frontmatter.test.js | 50 | - | - |
| mcp-http.test.js | 74 | - | tests/mcp-http.test.js — what the HTTP MCP server tells clients about its tools |
| mistakes-approval.test.js | 117 | - | tests/mistakes-approval.test.js |
| mistakes-cli.test.js | 184 | - | tests/mistakes-cli.test.js — `kb mistakes …` and `kb patterns …`. |
| mistakes-dashboard.test.js | 83 | - | tests/mistakes-dashboard.test.js — the Learning panel's data route and its page  |
| mistakes-delivery.test.js | 113 | - | tests/mistakes-delivery.test.js |
| mistakes-draft.test.js | 121 | - | tests/mistakes-draft.test.js |
| mistakes-import.test.js | 227 | - | tests/mistakes-import.test.js |
| mistakes-index.test.js | 73 | - | tests/mistakes-index.test.js — only patterns approved for teaching are searchabl |
| mistakes-metrics.test.js | 72 | - | tests/mistakes-metrics.test.js |
| mistakes-patterns.test.js | 154 | - | tests/mistakes-patterns.test.js |
| mistakes-review-fixes.test.js | 385 | - | tests/mistakes-review-fixes.test.js — regressions for the findings of the final  |
| mistakes-store.test.js | 171 | - | tests/mistakes-store.test.js |
| mistakes-surfaces.test.js | 159 | - | tests/mistakes-surfaces.test.js — the MCP tools, the /api/v1 routes and the KB m |
| npx-compat.test.js | 53 | - | - |
| paths.test.js | 16 | - | - |
| register.test.js | 60 | - | - |
| restore.test.js | 688 | - | tests/restore.test.js — round-trip, preflight, collision tests |
| search-hybrid.test.js | 137 | - | - |
| setup.test.js | 31 | - | - |
| tools.test.js | 234 | - | - |
| trust.test.js | 67 | - | - |
| v1-restore.test.js | 115 | - | tests/v1-restore.test.js — HTTP /export and /restore input handling |
| v1.test.js | 234 | - | tests/v1.test.js |
| vault-indexer.test.js | 39 | - | Test Research |
| vault-parser.test.js | 72 | - | Test Note |
| vision.test.js | 301 | - | --------------------------------------------------------------------------- |

## tests/helpers/

| File | Lines | Exports | Purpose |
|------|-------|---------|---------|
| oauth-flow.js | 107 | REDIRECT_URI, createOAuthClient | tests/helpers/oauth-flow.js — drive the real OAuth provider in-process the way |

## Key Data Flows

1. **Intake:** Obsidian clip → sync → vault → `scanVault()` → `parseVaultNote()` → `upsertVaultFile()` → SQLite
2. **Classify:** `processNewClippings()` → `classifyNote()` (claude CLI) → update frontmatter → reindex
3. **Search:** `kb_context` (summaries) → `kb_search` (FTS5) → `kb_search_smart` (FTS5 + embeddings)
4. **Safety:** Hook intercepts Bash → pattern match → `reviewDestructiveAction()` → KB search → block/allow
5. **Capture:** `captureSession()` / `captureFix()` → write to vault → `indexVault()` → searchable

## MCP Tools (16 total)
| Tool | Purpose |
|------|---------|
| kb_search | FTS5 keyword search |
| kb_context | Token-efficient summary briefing (98% savings) |
| kb_search_smart | Hybrid keyword + semantic search |
| kb_read | Read full document by ID |
| kb_list | List docs by type/tag |
| kb_write | Write new note to vault |
| kb_ingest | Ingest text into KB |
| kb_classify | Auto-classify new clippings |
| kb_capture_youtube | Capture YouTube transcript |
| kb_capture_web | Capture web article |
| kb_capture_session | Record debugging session |
| kb_capture_fix | Record bug fix |
| kb_vault_status | Vault indexing stats |
| kb_promote | Promote source to structured knowledge |
| kb_synthesize | Generate cross-source synthesis |
| kb_safety_check | Review destructive action before executing |
