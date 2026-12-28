import { generateEmbedding, cosineSimilarity, bufferToEmbedding } from './embed.js';
import { getDb, searchDocuments } from '../db.js';
import { isSensitive, redactResult } from '../sensitivity.js';
import { applyTrust } from '../trust.js';
import { getLinks, applySupersession } from '../supersession.js';

// Retrieval measured in the 2026-10-24 grid (KB "KB retrieval upgrade eval RESULT"): RRF of FTS + semantic,
// then a local MiniLM-L6 cross-encoder over the top 30, beat FTS on dev and held-out questions.
const POOL = 30;
const RERANK_TIMEOUT_MS = Number(process.env.KB_RERANK_TIMEOUT_MS || 5000);
const REMOTE_TIMEOUT_MS = Number(process.env.KB_SEARCH_REMOTE_TIMEOUT_MS || 8000);

// Brute-force cosine similarity — fine for a few thousand notes.
export async function semanticSearch(query, { limit = 10, project, type } = {}) {
  const queryEmbedding = await generateEmbedding(query);

  let sql = `
    SELECT e.document_id, e.vault_path, e.chunk_text, e.embedding,
           d.title, d.doc_type, d.tags
    FROM embeddings e
    JOIN documents d ON d.id = e.document_id
  `;
  const conditions = [];
  const params = [];

  if (project) {
    sql += ' JOIN vault_files vf ON vf.document_id = e.document_id';
    conditions.push('vf.project = ?');
    params.push(project);
  }
  if (type) {
    conditions.push('d.doc_type = ?');
    params.push(type);
  }
  if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');

  const rows = getDb().prepare(sql).all(...params);

  const scored = rows.map(row => {
    const embedding = bufferToEmbedding(row.embedding);
    const score = cosineSimilarity(queryEmbedding, embedding);
    return {
      document_id: row.document_id,
      vault_path: row.vault_path,
      title: row.title,
      type: row.doc_type,
      tags: row.tags,
      chunk_preview: row.chunk_text?.slice(0, 200),
      score,
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

// Reciprocal-rank fusion. Each list is an array of results with an `id`; earlier rank = more weight.
export function rrfFuse(lists, k = 60) {
  const score = new Map();
  const merged = new Map();
  for (const list of lists) {
    list.forEach((r, i) => {
      score.set(r.id, (score.get(r.id) || 0) + 1 / (k + i + 1));
      merged.set(r.id, { ...(merged.get(r.id) || {}), ...r });
    });
  }
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id, rrf]) => ({ ...merged.get(id), rrf_score: rrf }));
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Text a reranker may see. Sensitive notes contribute their title only, never their body.
export function passageFor(doc) {
  if (!doc) return '';
  if (isSensitive(doc)) return doc.title || '';
  return `${doc.title || ''}\n${(doc.content || '').slice(0, 2000)}`;
}

async function defaultRerank(query, passages) {
  const { scorePairs } = await import('./rerank.js');
  return scorePairs(process.env.KB_RERANK_MODEL || 'minilm-l6', query, passages, { cacheDir: process.env.KB_MODEL_CACHE });
}

/**
 * FTS + semantic, fused with RRF, then reranked by a local cross-encoder.
 * Any failure degrades instead of erroring: semantic failure -> FTS only; reranker failure/timeout -> fused order.
 * `deps` lets tests replace the expensive parts.
 */
export async function hybridSearch(query, { limit = 10, project, type } = {}, deps = {}) {
  const fts = deps.fts || ((q, n) => searchDocuments(q, n));
  const semantic = deps.semantic || ((q, o) => semanticSearch(q, o));
  const rerank = deps.rerank || defaultRerank;
  const getDoc = deps.getDoc || ((id) => getDb().prepare('SELECT id, title, content, tags, source, doc_type FROM documents WHERE id = ?').get(id));
  const rerankOn = deps.rerankOn ?? (process.env.KB_RERANK || 'on') !== 'off';
  const trustOn = deps.trustOn ?? (process.env.KB_TRUST || 'on') !== 'off';

  const ftsRows = fts(query, POOL).map(r => ({ ...r, retrieved_by: 'fts' }));
  let semRows = [];
  try {
    semRows = (await semantic(query, { limit: POOL, project, type }))
      .map(r => ({ id: r.document_id, ...r, retrieved_by: 'semantic' }));
  } catch {
    semRows = []; // no embeddings yet, or the embedder failed: keep FTS
  }

  let ranked = rrfFuse([ftsRows, semRows]).slice(0, POOL);
  let retrieval = semRows.length ? 'rrf' : 'fts';

  if (rerankOn && ranked.length > 1) {
    try {
      const passages = ranked.map(r => passageFor(getDoc(r.id)) || r.title || '');
      const scores = await withTimeout(rerank(query, passages), RERANK_TIMEOUT_MS);
      ranked = ranked
        .map((r, i) => ({ ...r, rerank_score: scores[i], _i: i }))
        .sort((a, b) => b.rerank_score - a.rerank_score || a._i - b._i)
        .map(({ _i, ...r }) => r);
      retrieval += '+rerank';
    } catch {
      // keep the fused order
    }
  }

  if (trustOn) ranked = applyTrust(ranked, getDoc);
  const supersedeOn = deps.supersedeOn ?? (process.env.KB_SUPERSESSION || 'on') !== 'off';
  if (supersedeOn) {
    const links = deps.links || getLinks();
    const fetchDoc = (id) => getDb().prepare('SELECT id, title, doc_type, tags FROM documents WHERE id = ?').get(id);
    ranked = applySupersession(ranked, links, fetchDoc);
  }

  return ranked.slice(0, limit).map(r => redactResult({ ...r, retrieval }, getDoc(r.id)));
}

// Only the long-running KB server loads the models (one copy, ~370 MB). Agent-spawned MCP processes call it.
let localSearch = false;
export function setLocalSearch(on) { localSearch = on; }
export function isLocalSearch() { return localSearch; }

function ftsOnly(query, limit) {
  const getDoc = (id) => getDb().prepare('SELECT id, title, content, tags, source, doc_type FROM documents WHERE id = ?').get(id);
  const rows = searchDocuments(query, Math.max(limit, POOL)).map(r => ({ ...r, retrieved_by: 'fts', retrieval: 'fts-fallback' }));
  const ranked = (process.env.KB_TRUST || 'on') !== 'off' ? applyTrust(rows, getDoc) : rows;
  return ranked.slice(0, limit).map(r => redactResult(r, getDoc(r.id)));
}

/**
 * The search agents get. KB_SEARCH_MODE=fts restores plain full-text search everywhere (rollback switch).
 */
export async function smartSearch(query, { limit = 10, project, type } = {}, deps = {}) {
  if ((process.env.KB_SEARCH_MODE || 'smart') === 'fts') return ftsOnly(query, limit);
  if (deps.local ?? localSearch) return hybridSearch(query, { limit, project, type }, deps);

  const doFetch = deps.fetch || globalThis.fetch;
  const key = process.env.KB_API_KEY_CLAUDE || process.env.KB_API_KEY_OPENAI || process.env.KB_API_KEY_GEMINI;
  const port = process.env.KB_PORT || 3838;
  if (!key || !doFetch) return ftsOnly(query, limit);
  try {
    const url = new URL(`http://127.0.0.1:${port}/api/v1/search/smart`);
    url.searchParams.set('q', query);
    url.searchParams.set('limit', String(limit));
    if (project) url.searchParams.set('project', project);
    if (type) url.searchParams.set('type', type);
    const res = await withTimeout(doFetch(url, { headers: { 'X-API-Key': key } }), REMOTE_TIMEOUT_MS);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (!Array.isArray(body.results)) throw new Error('bad response');
    return body.results;
  } catch {
    return ftsOnly(query, limit);
  }
}
