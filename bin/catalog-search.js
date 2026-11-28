#!/usr/bin/env node
// cdc-search: a search-only instance of this KB's engine over a media catalog (CutDaCord's On Demand titles).
// Its own SQLite file (CDC_SEARCH_DB), its own port, catalog data only. It never loads src/db.js or src/paths.js,
// so it never opens ~/.knowledge-base. Env: CDC_SEARCH_DB, CDC_SEARCH_TOKEN, CDC_SEARCH_PORT (3840),
// CDC_SEARCH_HOST (0.0.0.0), KB_RERANK_MODEL (minilm-l6), KB_MODEL_CACHE.
import { openCatalog } from '../src/catalog/store.js';
import { createCatalogApp } from '../src/catalog/server.js';
import { generateEmbedding } from '../src/embeddings/embed.js';
import { scorePairs } from '../src/embeddings/rerank.js';

const dbPath = process.env.CDC_SEARCH_DB;
if (!dbPath) {
  console.error('cdc-search: CDC_SEARCH_DB is required');
  process.exit(2);
}
const model = process.env.KB_RERANK_MODEL || 'minilm-l6';
const rerank = (q, passages) => scorePairs(model, q, passages,
  { maxLength: 128, batchSize: 20, cacheDir: process.env.KB_MODEL_CACHE });

const db = openCatalog(dbPath);
const app = createCatalogApp({ db, token: process.env.CDC_SEARCH_TOKEN, embed: generateEmbedding, rerank });
await generateEmbedding('warm up');
await rerank('warm up', ['warm up']);
const port = Number(process.env.CDC_SEARCH_PORT || 3840);
app.listen(port, process.env.CDC_SEARCH_HOST || '0.0.0.0', () => console.log(`cdc-search listening on ${port}`));
