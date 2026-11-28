// cdc-search queries: the notes KB's hybrid search over the catalog. FTS5 + in-memory semantic scan, fused with
// rrfFuse, the top of the pool reranked by the local MiniLM cross-encoder; the same degrade rules. Scope filters
// (type, services, genre, decade, row) are part of both legs, so a scoped search ranks only titles in scope.
import { rrfFuse } from '../embeddings/fuse.js';
import { DIMENSIONS, passageOf } from './index.js';

const LEG = 60; // per leg; the endpoint overfetches for member filtering
const POOL = 20; // reranked (the 2026-11-28 timing: 20 short passages fit the 200 ms budget, 30 don't reliably)
const RERANK_DEADLINE_MS = Number(process.env.CDC_SEARCH_RERANK_DEADLINE_MS || 110);
const MIN_COSINE = Number(process.env.CDC_SEARCH_MIN_COSINE || 0.25); // chosen on dev, eval/catalog/RESULTS.md
const MAX_QUERY = 200;
const MAX_TERMS = 12;
const NEW_DAYS = 90;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TYPES = { movie: 0, tv: 1 };

const isId = (v) => Number.isSafeInteger(v) && v > 0;

/** Throws "bad scope: ..." unless every filter is well formed. Returns the scope with defaults filled. */
export function checkScope(scope) {
  const bad = (why) => { throw new Error(`bad scope: ${why}`); };
  if (!scope || !(scope.media_type in TYPES)) bad('media_type must be movie or tv');
  const { services, genre, decade, row, today } = scope;
  if (services !== undefined && services !== null
      && !(Array.isArray(services) && services.length > 0 && services.length <= 20 && services.every(isId))) bad('services');
  if (genre !== undefined && genre !== null && !isId(genre)) bad('genre');
  if (decade !== undefined && decade !== null && !(Number.isInteger(decade) && decade % 10 === 0 && decade >= 1900
      && decade <= 2100)) bad('decade');
  if (row !== undefined && row !== null && row !== 'new' && row !== 'trending') bad('row');
  if (row === 'new' && !(typeof today === 'string' && DAY.test(today))) bad('today');
  return { media_type: scope.media_type, services: services ?? null, genre: genre ?? null, decade: decade ?? null,
    row: row ?? null, today: today ?? null };
}

function terms(query) {
  return (String(query).slice(0, MAX_QUERY).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
    .filter(t => t.length > 1 || /\p{N}/u.test(t)).slice(0, MAX_TERMS);
}

/** Keyword leg. AND of the terms first (precision), then OR to fill (recall), like the notes KB. */
export function ftsLeg(db, query, scope, limit = LEG) {
  const s = checkScope(scope);
  const words = terms(query);
  if (!words.length) return [];
  const where = ['catalog_fts MATCH ?', 't.media_type = ?'];
  const params = [s.media_type];
  if (s.decade !== null) { where.push('t.decade = ?'); params.push(s.decade); }
  if (s.row === 'trending') where.push('t.trending = 1');
  if (s.row === 'new') {
    where.push(`t.release_date <= ? AND t.release_date >= date(?, '-${NEW_DAYS} days')`);
    params.push(s.today, s.today);
  }
  if (s.services) {
    where.push(`EXISTS (SELECT 1 FROM catalog_title_services cs WHERE cs.title_id = t.id
      AND cs.service_id IN (${s.services.map(() => '?').join(', ')}))`);
    params.push(...s.services);
  }
  if (s.genre !== null) {
    where.push('EXISTS (SELECT 1 FROM catalog_title_genres cg WHERE cg.title_id = t.id AND cg.genre_id = ?)');
    params.push(s.genre);
  }
  // CROSS JOIN keeps FTS5 as the outer loop: with a plain JOIN SQLite may walk catalog_titles by the scope index and
  // run the MATCH once per title (475 ms on 4k titles). The scope stays in this query, ahead of the LIMIT.
  const stmt = db.prepare(`SELECT t.id, t.media_type, t.tmdb_id, t.title FROM catalog_fts
    CROSS JOIN catalog_titles t ON t.id = catalog_fts.rowid WHERE ${where.join(' AND ')}
    ORDER BY bm25(catalog_fts, 10.0, 1.0, 2.0, 3.0), t.popularity DESC LIMIT ?`);
  const quoted = words.map(w => `"${w}" *`);
  const out = stmt.all(quoted.join(' AND '), ...params, limit);
  if (out.length < limit && words.length > 1) {
    const seen = new Set(out.map(r => r.id));
    for (const r of stmt.all(quoted.join(' OR '), ...params, limit)) {
      if (out.length >= limit) break;
      if (!seen.has(r.id)) out.push(r);
    }
  }
  return out.map(r => ({ ...r, retrieved_by: 'fts' }));
}

/** Every vector in memory with the tags the scope needs. Reload after each commit. */
export function loadVectors(db) {
  const rows = db.prepare(`SELECT t.id, t.media_type, t.tmdb_id, t.decade, t.trending, t.release_date, v.embedding
    FROM catalog_vectors v JOIN catalog_titles t ON t.id = v.title_id ORDER BY t.id`).all()
    .filter(r => r.embedding.byteLength === DIMENSIONS * 4);
  const n = rows.length;
  const tags = (table, column) => {
    const m = new Map();
    for (const r of db.prepare(`SELECT title_id, ${column} AS v FROM ${table}`).all()) {
      if (!m.has(r.title_id)) m.set(r.title_id, []);
      m.get(r.title_id).push(r.v);
    }
    return m;
  };
  const services = tags('catalog_title_services', 'service_id');
  const genres = tags('catalog_title_genres', 'genre_id');
  const v = {
    n, ids: new Int32Array(n), tmdb: new Int32Array(n), type: new Uint8Array(n), decade: new Int16Array(n),
    trending: new Uint8Array(n), release: new Array(n), services: new Array(n), genres: new Array(n),
    matrix: new Float32Array(n * DIMENSIONS),
  };
  rows.forEach((r, i) => {
    v.ids[i] = r.id; v.tmdb[i] = r.tmdb_id; v.type[i] = TYPES[r.media_type]; v.decade[i] = r.decade ?? 0;
    v.trending[i] = r.trending; v.release[i] = r.release_date; v.services[i] = services.get(r.id) || [];
    v.genres[i] = genres.get(r.id) || [];
    v.matrix.set(new Float32Array(r.embedding.buffer, r.embedding.byteOffset, DIMENSIONS), i * DIMENSIONS);
  });
  return v;
}

function minusDays(day, days) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/** Semantic leg: cosine over the rows in scope only (vectors are normalised), best `limit` above MIN_COSINE. */
export function semanticLeg(v, queryVector, scope, limit = LEG, { minCosine = MIN_COSINE } = {}) {
  const s = checkScope(scope);
  const type = TYPES[s.media_type];
  const wanted = s.services ? new Set(s.services) : null;
  const since = s.row === 'new' ? minusDays(s.today, NEW_DAYS) : null;
  const hits = [];
  for (let i = 0; i < v.n; i++) {
    if (v.type[i] !== type) continue;
    if (s.decade !== null && v.decade[i] !== s.decade) continue;
    if (s.row === 'trending' && !v.trending[i]) continue;
    if (since && !(v.release[i] && v.release[i] >= since && v.release[i] <= s.today)) continue;
    if (wanted && !v.services[i].some(x => wanted.has(x))) continue;
    if (s.genre !== null && !v.genres[i].includes(s.genre)) continue;
    let dot = 0;
    const off = i * DIMENSIONS;
    for (let k = 0; k < DIMENSIONS; k++) dot += queryVector[k] * v.matrix[off + k];
    if (dot >= minCosine) hits.push([dot, i]);
  }
  hits.sort((a, b) => b[0] - a[0]);
  return hits.slice(0, limit).map(([score, i]) => ({
    id: v.ids[i], media_type: s.media_type, tmdb_id: v.tmdb[i], score, retrieved_by: 'semantic' }));
}

function withDeadline(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('rerank deadline')), ms); })])
    .finally(() => clearTimeout(timer));
}

/**
 * Hybrid catalog search. Degrades instead of failing: embedder failure -> keyword only; reranker failure or a
 * rerank past the deadline -> the fused order. Returns { results: [{ media_type, tmdb_id }], retrieval }.
 */
export async function catalogSearch(db, vectors, query, scope,
  { limit = LEG, rerankDeadlineMs = RERANK_DEADLINE_MS, minCosine = MIN_COSINE } = {},
  { embed, rerank }) {
  const s = checkScope(scope);
  const q = String(query ?? '').slice(0, MAX_QUERY).trim();
  if (!terms(q).length) return { results: [], retrieval: 'none' };
  const fts = ftsLeg(db, q, s, LEG);
  let sem = [];
  try {
    sem = semanticLeg(vectors, await embed(q), s, LEG, { minCosine });
  } catch {
    sem = [];
  }
  let ranked = rrfFuse([fts, sem]);
  let retrieval = sem.length ? 'rrf' : 'fts';
  if (rerank && ranked.length > 1) {
    const head = ranked.slice(0, POOL);
    try {
      const get = db.prepare('SELECT title, year, genres, overview FROM catalog_titles WHERE id = ?');
      const passages = head.map(r => passageOf(get.get(r.id) || { title: r.title || '' }));
      const scores = await withDeadline(Promise.resolve().then(() => rerank(q, passages)), rerankDeadlineMs);
      const reordered = head.map((r, i) => ({ ...r, rerank_score: scores[i], _i: i }))
        .sort((a, b) => b.rerank_score - a.rerank_score || a._i - b._i).map(({ _i, ...r }) => r);
      ranked = [...reordered, ...ranked.slice(POOL)];
      retrieval += '+rerank';
    } catch {
      // keep the fused order
    }
  }
  return { results: ranked.slice(0, limit).map(r => ({ media_type: r.media_type, tmdb_id: r.tmdb_id })), retrieval };
}
