// cdc-search indexing: batches of catalog docs under a generation id, then a commit that drops every title the
// generation didn't include. Only docs whose text changed are embedded again.
import { createHash } from 'node:crypto';
import { getMeta, setMeta } from './store.js';

export const MAX_BATCH = 1000;
export const DIMENSIONS = 384;
const MIN_COMMIT_RATIO = 0.5; // a generation under half of the index is a partial push: refuse it
const GENERATION = /^[A-Za-z0-9_.:-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const isId = (v) => Number.isSafeInteger(v) && v > 0;
const isText = (v, max) => typeof v === 'string' && v.length <= max;
const optional = (v, ok) => v === undefined || v === null || ok(v);
const list = (v, ok, max) => v === undefined || (Array.isArray(v) && v.length <= max && v.every(ok));

/** The normalised doc, or null when any field has the wrong type or size. */
export function cleanDoc(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  const ok = (d.media_type === 'movie' || d.media_type === 'tv') && isId(d.tmdb_id)
    && typeof d.title === 'string' && d.title.trim() !== '' && d.title.length <= 500
    && optional(d.year, v => Number.isInteger(v) && v >= 1800 && v <= 2200)
    && optional(d.release_date, v => typeof v === 'string' && DAY.test(v))
    && optional(d.trending, v => typeof v === 'boolean')
    && optional(d.popularity, v => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    && optional(d.overview, v => isText(v, 10000))
    && list(d.genres, v => isText(v, 100), 50) && list(d.cast_names, v => isText(v, 200), 50)
    && list(d.genre_ids, isId, 50) && list(d.service_ids, isId, 50);
  if (!ok) return null;
  return {
    media_type: d.media_type, tmdb_id: d.tmdb_id, title: d.title.trim(), year: d.year ?? null,
    decade: d.year ? Math.floor(d.year / 10) * 10 : null, release_date: d.release_date ?? null,
    trending: d.trending ? 1 : 0, popularity: d.popularity ?? 0, overview: d.overview ?? '',
    genres: (d.genres ?? []).join(', '), cast_names: (d.cast_names ?? []).join(', '),
    genre_ids: [...new Set(d.genre_ids ?? [])], service_ids: [...new Set(d.service_ids ?? [])],
  };
}

/** What is embedded for a title: title, year, genres, overview and top cast (cdc-8jlp spec). */
export function docText(d) {
  const join = (v) => (Array.isArray(v) ? v.join(', ') : v || '');
  return [`${d.title}${d.year ? ` (${d.year})` : ''}`, join(d.genres), d.overview || '', join(d.cast_names)]
    .filter(Boolean).join('. ');
}

/** What the reranker sees: title, year, genres and the start of the overview. */
export function passageOf(row) {
  return `${row.title}${row.year ? ` (${row.year})` : ''}. ${row.genres || ''}. ${(row.overview || '').slice(0, 600)}`;
}

function checkGeneration(generation) {
  if (typeof generation !== 'string' || !GENERATION.test(generation)) throw new Error('bad generation');
}

/**
 * Upsert one batch. Rejected docs are counted, not raised. The embedder runs before the write (better-sqlite3
 * transactions are synchronous); if it fails the whole batch fails and nothing is written.
 */
export async function upsertBatch(db, generation, docs, { embed }) {
  checkGeneration(generation);
  if (!Array.isArray(docs) || docs.length > MAX_BATCH) throw new Error(`batch must be a list of at most ${MAX_BATCH}`);
  const counts = { added: 0, updated: 0, unchanged: 0, rejected: 0 };
  const byKey = new Map();
  for (const raw of docs) {
    const d = cleanDoc(raw);
    if (!d) { counts.rejected += 1; continue; }
    byKey.set(`${d.media_type}:${d.tmdb_id}`, d);
  }
  const find = db.prepare(`SELECT t.id, t.text_hash, v.title_id IS NOT NULL AS has_vector FROM catalog_titles t
    LEFT JOIN catalog_vectors v ON v.title_id = t.id WHERE t.media_type = ? AND t.tmdb_id = ?`);
  const work = [];
  for (const d of byKey.values()) {
    const text = docText(d);
    const hash = createHash('sha256').update(text).digest('hex');
    const existing = find.get(d.media_type, d.tmdb_id);
    const embedNeeded = !existing || existing.text_hash !== hash || !existing.has_vector;
    const vector = embedNeeded ? await embed(text) : null;
    if (vector && !(vector instanceof Float32Array && vector.length === DIMENSIONS)) throw new Error('embedder returned a bad vector');
    work.push({ d, hash, existing, vector });
  }
  const insert = db.prepare(`INSERT INTO catalog_titles (media_type, tmdb_id, title, year, decade, release_date, trending,
    popularity, overview, genres, cast_names, text_hash, generation)
    VALUES (@media_type, @tmdb_id, @title, @year, @decade, @release_date, @trending, @popularity, @overview, @genres,
    @cast_names, @hash, @generation)`);
  const update = db.prepare(`UPDATE catalog_titles SET title = @title, year = @year, decade = @decade,
    release_date = @release_date, trending = @trending, popularity = @popularity, overview = @overview, genres = @genres,
    cast_names = @cast_names, text_hash = @hash, generation = @generation WHERE id = @id`);
  const touch = db.prepare(`UPDATE catalog_titles SET year = @year, decade = @decade, release_date = @release_date,
    trending = @trending, popularity = @popularity, generation = @generation WHERE id = @id`);
  const clearServices = db.prepare('DELETE FROM catalog_title_services WHERE title_id = ?');
  const clearGenres = db.prepare('DELETE FROM catalog_title_genres WHERE title_id = ?');
  const addService = db.prepare('INSERT INTO catalog_title_services (service_id, title_id) VALUES (?, ?)');
  const addGenre = db.prepare('INSERT INTO catalog_title_genres (genre_id, title_id) VALUES (?, ?)');
  const putVector = db.prepare(`INSERT INTO catalog_vectors (title_id, embedding) VALUES (?, ?)
    ON CONFLICT (title_id) DO UPDATE SET embedding = excluded.embedding`);
  db.transaction(() => {
    for (const { d, hash, existing, vector } of work) {
      const row = { ...d, hash, generation };
      let id;
      if (!existing) {
        id = Number(insert.run(row).lastInsertRowid);
        counts.added += 1;
      } else if (existing.text_hash !== hash) {
        update.run({ ...row, id: existing.id });
        id = existing.id;
        counts.updated += 1;
      } else {
        touch.run({ ...row, id: existing.id });
        id = existing.id;
        counts.unchanged += 1;
      }
      clearServices.run(id);
      clearGenres.run(id);
      for (const s of d.service_ids) addService.run(s, id);
      for (const g of d.genre_ids) addGenre.run(g, id);
      if (vector) putVector.run(id, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength));
    }
  })();
  return counts;
}

/** Make `generation` the index: drop every title it didn't include. Refused when it holds under half the index. */
export function commitGeneration(db, generation, { minRatio = MIN_COMMIT_RATIO } = {}) {
  checkGeneration(generation);
  return db.transaction(() => {
    const kept = db.prepare('SELECT count(*) AS n FROM catalog_titles WHERE generation = ?').get(generation).n;
    const total = db.prepare('SELECT count(*) AS n FROM catalog_titles').get().n;
    if (kept === 0) throw new Error('nothing indexed under this generation');
    if (getMeta(db, 'generation') !== null && kept < minRatio * total) {
      throw new Error(`generation holds ${kept} of ${total} titles, under half of the index`);
    }
    const removed = db.prepare('DELETE FROM catalog_titles WHERE generation != ?').run(generation).changes;
    setMeta(db, 'generation', generation);
    return { kept, removed };
  })();
}
