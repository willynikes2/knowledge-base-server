// Code search over the code_* tables: FTS + semantic, fused with RRF, reranked by the local cross-encoder
// (the code-index eval picked rerank on: dev K hit@5 0.87 vs 0.78 without; tasks/todo.md step 12).
import { getDb } from '../db.js';
import { rrfFuse, isLocalSearch } from '../embeddings/search.js';
import { ensureCodeSchema } from './indexer.js';

const POOL = 30;

function ftsQuery(query) {
  const terms = query.replace(/['"]/g, '').split(/\s+/).map(t => t.replace(/[^\w.-]/g, '')).filter(t => t.length > 1);
  return terms.length ? terms.map(t => `"${t}" *`).join(' OR ') : null;
}

export function codeFts(query, limit = POOL) {
  const db = getDb();
  ensureCodeSchema(db);
  const q = ftsQuery(query);
  if (!q) return [];
  return db.prepare(`SELECT c.id, c.title, c.file_path, c.symbol, c.start_line, c.end_line,
      snippet(code_fts, 1, '<mark>', '</mark>', '...', 30) AS snippet,
      bm25(code_fts, 10.0, 1.0, 5.0) AS rank
    FROM code_fts f JOIN code_chunks c ON c.id = f.rowid
    WHERE code_fts MATCH ? ORDER BY rank LIMIT ?`).all(q, limit);
}

export async function codeSemantic(query, limit = POOL, deps = {}) {
  const db = getDb();
  ensureCodeSchema(db);
  const { generateEmbedding, bufferToEmbedding, cosineSimilarity } = await import('../embeddings/embed.js');
  const qv = await (deps.embed || generateEmbedding)(query);
  const rows = db.prepare(`SELECT c.id, c.title, c.file_path, c.symbol, c.start_line, c.end_line, e.embedding
    FROM code_embeddings e JOIN code_chunks c ON c.id = e.chunk_id`).all();
  return rows
    .map(r => ({ id: r.id, title: r.title, file_path: r.file_path, symbol: r.symbol, start_line: r.start_line, end_line: r.end_line,
      score: cosineSimilarity(qv, bufferToEmbedding(r.embedding)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/** Search code. Degrades like note search: semantic failure -> FTS only; reranker failure -> fused order. */
export async function codeSearch(query, { limit = 10 } = {}, deps = {}) {
  const ftsRows = (deps.fts || codeFts)(query, POOL);
  let sem = [];
  try { sem = await (deps.semantic || codeSemantic)(query, POOL); } catch { sem = []; }
  let ranked = rrfFuse([ftsRows, sem]).slice(0, POOL);
  let retrieval = sem.length ? 'rrf' : 'fts';
  const rerankOn = deps.rerankOn ?? (process.env.KB_CODE_RERANK || 'on') !== 'off';
  if (rerankOn && ranked.length > 1) {
    try {
      const getChunk = deps.getChunk || ((id) => getDb().prepare('SELECT content FROM code_chunks WHERE id = ?').get(id));
      const passages = ranked.map(r => (getChunk(r.id)?.content || r.title || '').slice(0, 2000));
      const rerank = deps.rerank || (async (q, p) => (await import('../embeddings/rerank.js')).scorePairs(
        process.env.KB_RERANK_MODEL || 'minilm-l6', q, p, { cacheDir: process.env.KB_MODEL_CACHE }));
      let timer;
      const scores = await Promise.race([
        rerank(query, passages),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('rerank timeout')), Number(process.env.KB_RERANK_TIMEOUT_MS || 5000)); }),
      ]).finally(() => clearTimeout(timer));
      ranked = ranked.map((r, i) => ({ ...r, rerank_score: scores[i], _i: i }))
        .sort((a, b) => b.rerank_score - a.rerank_score || a._i - b._i).map(({ _i, ...r }) => r);
      retrieval += '+rerank';
    } catch { /* keep fused order */ }
  }
  return ranked.slice(0, limit).map(r => ({ ...r, retrieval }));
}

/**
 * What agents call. In the KB server: search locally. In an agent's MCP process: ask the KB server
 * (one copy of the models), falling back to keyword-only code search if it is down or slow.
 */
export async function smartCodeSearch(query, { limit = 10 } = {}, deps = {}) {
  if (deps.local ?? isLocalSearch()) return codeSearch(query, { limit }, deps);
  const doFetch = deps.fetch || globalThis.fetch;
  const key = process.env.KB_API_KEY_CLAUDE || process.env.KB_API_KEY_OPENAI || process.env.KB_API_KEY_GEMINI;
  const port = process.env.KB_PORT || 3838;
  const fallback = () => codeFts(query, limit).map(r => ({ ...r, retrieval: 'fts-fallback' }));
  if (!key || !doFetch) return fallback();
  try {
    const url = new URL(`http://127.0.0.1:${port}/api/v1/search/code`);
    url.searchParams.set('q', query);
    url.searchParams.set('limit', String(limit));
    let timer;
    const res = await Promise.race([
      doFetch(url, { headers: { 'X-API-Key': key } }),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), Number(process.env.KB_SEARCH_REMOTE_TIMEOUT_MS || 8000)); }),
    ]).finally(() => clearTimeout(timer));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (!Array.isArray(body.results)) throw new Error('bad response');
    return body.results;
  } catch {
    return fallback();
  }
}
