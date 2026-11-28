// cdc-search: CutDaCord's own search-only KB instance over its On Demand catalog (cdc-8jlp slice 2).
// Same engine as the notes KB (rrfFuse, MiniLM embedder, MiniLM cross-encoder, the same degrade rules), its own
// SQLite file, catalog data only. Scope filters (type, service, genre, decade, row) run inside both legs.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { rrfFuse as fuseDirect } from '../src/embeddings/fuse.js';
import { openCatalog } from '../src/catalog/store.js';
import { upsertBatch, commitGeneration, docText, MAX_BATCH } from '../src/catalog/index.js';
import { loadVectors, catalogSearch, ftsLeg, semanticLeg } from '../src/catalog/search.js';
import { createCatalogApp } from '../src/catalog/server.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const D = 384;

// A deterministic stand-in for MiniLM: words hashed into 384 dims, normalised. Docs sharing words with the query
// score higher, which is all the semantic-leg tests need.
function fakeEmbed(text) {
  const v = new Float32Array(D);
  for (const w of String(text).toLowerCase().match(/[a-z0-9]+/g) || []) {
    let h = 2166136261;
    for (const ch of w) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    v[Math.abs(h) % D] += 1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map(x => x / n);
}
const embedCounter = () => {
  const calls = [];
  const embed = async (t) => { calls.push(t); return fakeEmbed(t); };
  return { embed, calls };
};

const doc = (tmdb, over = {}) => ({
  media_type: 'movie', tmdb_id: tmdb, title: `Title ${tmdb}`, year: 2015, release_date: '2015-06-01',
  trending: false, popularity: 1, overview: '', genre_ids: [], genres: [], service_ids: [], cast_names: [], ...over,
});

let dir, db;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cdc-search-')); db = openCatalog(join(dir, 'catalog.db')); });
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

async function index(docs, generation = 'g1', embed = fakeEmbed) {
  const counts = await upsertBatch(db, generation, docs, { embed: async t => embed(t) });
  return { counts, commit: commitGeneration(db, generation) };
}
const ids = (rows) => rows.map(r => `${r.media_type}:${r.tmdb_id}`);
const scope = (over = {}) => ({ media_type: 'movie', today: '2026-11-28', ...over });

describe('the engine is the notes KB engine', () => {
  it('rrfFuse lives in a module without the database, and search.js re-exports the same function', async () => {
    const viaSearch = await import('../src/embeddings/search.js');
    assert.strictEqual(viaSearch.rrfFuse, fuseDirect);
    assert.deepStrictEqual(fuseDirect([[{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 3 }]]).map(r => r.id), [2, 1, 3]);
  });

  it('nothing cdc-search loads can reach the notes database or ~/.knowledge-base', () => {
    const seen = new Set();
    const walk = (file) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(/(?:import\s[^'"]*?from\s*|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g)) {
        walk(resolve(dirname(file), m[1]));
      }
    };
    walk(join(ROOT, 'bin/catalog-search.js'));
    const local = [...seen].map(f => f.slice(ROOT.length + 1)).sort();
    for (const banned of ['src/db.js', 'src/paths.js', 'src/embeddings/search.js', 'src/server.js', 'src/mcp.js']) {
      assert.ok(!local.includes(banned), `${banned} is reachable: ${local.join(', ')}`);
    }
    assert.ok(local.includes('src/embeddings/fuse.js') && local.includes('src/embeddings/rerank.js'));
  });
});

describe('index', () => {
  it('embeds title, year, genres, overview and cast; a doc seen again unchanged is not embedded again', async () => {
    const d = doc(603, { title: 'The Matrix', year: 1999, genres: ['Action', 'Science Fiction'], overview: 'A hacker.',
      cast_names: ['Keanu Reeves', 'Carrie-Anne Moss'] });
    assert.match(docText(d), /The Matrix.*1999.*Action.*Science Fiction.*A hacker.*Keanu Reeves/s);
    const { embed, calls } = embedCounter();
    assert.deepStrictEqual(await upsertBatch(db, 'g1', [d], { embed }), { added: 1, updated: 0, unchanged: 0, rejected: 0 });
    commitGeneration(db, 'g1');
    // Services, popularity and trending change nightly without changing the text: no new embedding.
    const counts = await upsertBatch(db, 'g2', [{ ...d, service_ids: [8], popularity: 90, trending: true }], { embed });
    assert.deepStrictEqual(counts, { added: 0, updated: 0, unchanged: 1, rejected: 0 });
    assert.strictEqual(calls.length, 1);
    commitGeneration(db, 'g2');
    const vectors = loadVectors(db);
    const hits = semanticLeg(vectors, fakeEmbed('matrix'), scope({ services: [8], row: 'trending' }), 10);
    assert.deepStrictEqual(ids(hits), ['movie:603']);
    await upsertBatch(db, 'g3', [{ ...d, overview: 'A different hacker.' }], { embed });
    assert.strictEqual(calls.length, 2);
  });

  it('hostile docs are rejected one by one, the rest are indexed', async () => {
    const bad = [null, 'x', [], doc(0), doc(-1), doc('603'), doc(1.5), doc(5, { media_type: 'book' }),
      doc(6, { title: '' }), doc(7, { title: 42 }), doc(8, { service_ids: 'netflix' }), doc(9, { genre_ids: [true] }),
      doc(10, { year: '1999' }), doc(11, { overview: { x: 1 } }), doc(12, { cast_names: [null] }),
      doc(13, { release_date: 'yesterday' }), doc(14, { title: 'x'.repeat(5000) })];
    const counts = await upsertBatch(db, 'g1', [...bad, doc(100)], { embed: async t => fakeEmbed(t) });
    assert.deepStrictEqual(counts, { added: 1, updated: 0, unchanged: 0, rejected: bad.length });
  });

  it('a batch over MAX_BATCH or a generation that is not a short token is refused whole', async () => {
    await assert.rejects(upsertBatch(db, 'g1', Array.from({ length: MAX_BATCH + 1 }, (_, i) => doc(i + 1)),
      { embed: async t => fakeEmbed(t) }), /batch/);
    for (const g of ['', 'a b', 'x'.repeat(65), null, 5]) {
      await assert.rejects(upsertBatch(db, g, [doc(1)], { embed: async t => fakeEmbed(t) }), /generation/);
    }
  });

  it('commit drops titles missing from the generation, and the keyword index follows', async () => {
    await index([doc(1, { title: 'Heat' }), doc(2, { title: 'Ronin' }), doc(3, { title: 'Collateral' })], 'g1');
    const { commit } = await index([doc(1, { title: 'Heat' }), doc(3, { title: 'Collateral' })], 'g2');
    assert.deepStrictEqual(commit, { kept: 2, removed: 1 });
    assert.deepStrictEqual(ftsLeg(db, 'ronin', scope(), 10), []);
    assert.deepStrictEqual(ids(ftsLeg(db, 'heat', scope(), 10)), ['movie:1']);
  });

  it('a generation under half of the index is refused and changes nothing', async () => {
    await index(Array.from({ length: 10 }, (_, i) => doc(i + 1)), 'g1');
    await upsertBatch(db, 'g2', [doc(1), doc(2), doc(3), doc(4)], { embed: async t => fakeEmbed(t) });
    assert.throws(() => commitGeneration(db, 'g2'), /under half/);
    assert.strictEqual(db.prepare('SELECT count(*) n FROM catalog_titles').get().n, 10);
  });

  it('the same tmdb id as a movie and a series are two titles', async () => {
    await index([doc(1399, { title: 'Thrones movie' }), doc(1399, { media_type: 'tv', title: 'Thrones show' })]);
    assert.deepStrictEqual(ids(ftsLeg(db, 'thrones', scope(), 10)), ['movie:1399']);
    assert.deepStrictEqual(ids(ftsLeg(db, 'thrones', scope({ media_type: 'tv' }), 10)), ['tv:1399']);
  });
});

describe('scope runs inside the query', () => {
  // 80 strong non-Netflix matches, then one weak Netflix match: a filter applied after a top-N would lose it.
  async function crowded() {
    const docs = Array.from({ length: 80 }, (_, i) => doc(i + 1, { title: `Zombie zombie zombie ${i}`, popularity: 50 }));
    docs.push(doc(500, { title: 'A quiet film', overview: 'one zombie appears', service_ids: [8], genre_ids: [27],
      year: 1994, decade: 1990 }));
    await index(docs);
  }

  it('keyword leg', async () => {
    await crowded();
    assert.deepStrictEqual(ids(ftsLeg(db, 'zombie', scope({ services: [8] }), 5)), ['movie:500']);
    assert.deepStrictEqual(ids(ftsLeg(db, 'zombie', scope({ genre: 27 }), 5)), ['movie:500']);
    assert.deepStrictEqual(ids(ftsLeg(db, 'zombie', scope({ decade: 1990 }), 5)), ['movie:500']);
    assert.deepStrictEqual(ftsLeg(db, 'zombie', scope({ services: [9] }), 5), []);
  });

  it('semantic leg', async () => {
    await crowded();
    const v = loadVectors(db);
    assert.deepStrictEqual(ids(semanticLeg(v, fakeEmbed('zombie'), scope({ services: [8] }), 5)), ['movie:500']);
    assert.deepStrictEqual(ids(semanticLeg(v, fakeEmbed('zombie'), scope({ services: [9, 8], genre: 27, decade: 1990 }), 5)),
      ['movie:500']);
  });

  it('any of several provider ids counts (Max is 1899 and 384)', async () => {
    await index([doc(1, { title: 'Dune', service_ids: [384] }), doc(2, { title: 'Dune', service_ids: [1899] }),
      doc(3, { title: 'Dune', service_ids: [8] })]);
    assert.deepStrictEqual(ids(ftsLeg(db, 'dune', scope({ services: [1899, 384] }), 10)).sort(), ['movie:1', 'movie:2']);
  });

  it('rows new and trending', async () => {
    await index([doc(1, { title: 'Alien', release_date: '2026-11-01' }), doc(2, { title: 'Alien', release_date: '2026-12-25' }),
      doc(3, { title: 'Alien', release_date: '2025-01-01', trending: true })]);
    assert.deepStrictEqual(ids(ftsLeg(db, 'alien', scope({ row: 'new' }), 10)), ['movie:1']); // last 90 days, not future
    assert.deepStrictEqual(ids(ftsLeg(db, 'alien', scope({ row: 'trending' }), 10)), ['movie:3']);
  });

  it('a bad scope is refused, not ignored', async () => {
    await index([doc(1)]);
    for (const bad of [{ media_type: 'book' }, { media_type: undefined }, { services: 'netflix' }, { services: [true] },
      { genre: '27' }, { decade: 1995 }, { row: 'x' }, { row: 'new', today: 'soon' }]) {
      assert.throws(() => ftsLeg(db, 'title', scope(bad), 5), /scope/, JSON.stringify(bad));
    }
  });
});

describe('catalogSearch', () => {
  const deps = (over = {}) => ({ embed: async t => fakeEmbed(t), rerank: async (q, p) => p.map(() => 0), ...over });

  it('fuses both legs and reranks the pool; results past the pool keep the fused order', async () => {
    await index(Array.from({ length: 30 }, (_, i) => doc(i + 1, { title: `Heist ${i + 1}`, popularity: i })));
    const rerank = async (q, passages) => passages.map(p => (p.startsWith('Heist 7 ') ? 9 : 0));
    const out = await catalogSearch(db, loadVectors(db), 'heist', scope(), { limit: 25 }, deps({ rerank }));
    assert.strictEqual(out.retrieval, 'rrf+rerank');
    assert.strictEqual(out.results[0].tmdb_id, 7);
    assert.strictEqual(out.results.length, 25);
    assert.deepStrictEqual(new Set(out.results.map(r => r.tmdb_id)).size, 25);
  });

  it('degrades like the notes KB: semantic failure is keyword only, a rerank error or a late rerank keeps the fused order', async () => {
    await index([doc(1, { title: 'Heat' }), doc(2, { title: 'Heat wave' })]);
    const v = loadVectors(db);
    let out = await catalogSearch(db, v, 'heat', scope(), {}, deps({ embed: async () => { throw new Error('no model'); } }));
    assert.strictEqual(out.retrieval, 'fts+rerank');
    out = await catalogSearch(db, v, 'heat', scope(), {}, deps({ rerank: async () => { throw new Error('x'); } }));
    assert.strictEqual(out.retrieval, 'rrf');
    out = await catalogSearch(db, v, 'heat', scope(), { rerankDeadlineMs: 20 },
      deps({ rerank: () => new Promise(r => setTimeout(() => r([1, 2]), 200)) }));
    assert.strictEqual(out.retrieval, 'rrf');
    assert.strictEqual(out.results.length, 2);
  });

  it('the semantic cutoff can be set per search (the eval tunes it)', async () => {
    await index([doc(1, { title: 'Quiet', overview: 'zombie' }), doc(2, { title: 'Other', overview: 'nothing here' })]);
    const v = loadVectors(db);
    const noFts = deps({ rerank: undefined });
    const loose = await catalogSearch(db, v, 'zombie apocalypse film', scope(), { minCosine: -1 }, noFts);
    const strict = await catalogSearch(db, v, 'zombie apocalypse film', scope(), { minCosine: 0.99 }, noFts);
    assert.strictEqual(loose.results.length, 2);
    assert.deepStrictEqual(strict.results.map(r => r.tmdb_id), [1]); // keyword hit only
  });

  it('hostile query text never reaches FTS5 as syntax', async () => {
    await index([doc(1, { title: 'Heat' })]);
    const v = loadVectors(db);
    for (const q of ['"', '*', 'heat"', 'NEAR(heat', 'heat OR', '-heat', 'title:heat', '((', '^', '\u0000', 'é',
      'heat AND NOT', 'x'.repeat(5000), '   ']) {
      const out = await catalogSearch(db, v, q, scope(), {}, deps());
      assert.ok(Array.isArray(out.results), q);
    }
    assert.deepStrictEqual((await catalogSearch(db, v, '   ', scope(), {}, deps())).results, []);
  });
});

describe('server', () => {
  const TOKEN = 't'.repeat(32);
  async function start(over = {}) {
    const app = createCatalogApp({ db, token: TOKEN, embed: async t => fakeEmbed(t), rerank: async (q, p) => p.map(() => 0),
      ...over });
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = (path, body, token = TOKEN) => fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json',
        ...(token ? { 'x-cdc-search-token': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { server, call };
  }

  it('every route needs the token', async () => {
    const { server, call } = await start();
    try {
      for (const [path, body] of [['/health'], ['/catalog/search', { q: 'x', media_type: 'movie' }],
        ['/catalog/index', { generation: 'g1', docs: [] }], ['/catalog/commit', { generation: 'g1' }]]) {
        assert.strictEqual((await call(path, body, null)).status, 401, path);
        assert.strictEqual((await call(path, body, 'u'.repeat(32))).status, 401, path);
      }
    } finally { server.close(); }
  });

  it('index, commit and search round trip; a bad request is 400', async () => {
    const { server, call } = await start();
    try {
      let res = await call('/catalog/index', { generation: 'g1', docs: [doc(603, { title: 'The Matrix', service_ids: [8] })] });
      assert.deepStrictEqual(await res.json(), { added: 1, updated: 0, unchanged: 0, rejected: 0 });
      res = await call('/catalog/commit', { generation: 'g1' });
      assert.deepStrictEqual(await res.json(), { kept: 1, removed: 0 });
      res = await call('/catalog/search', { q: 'matrix', media_type: 'movie', services: [8], today: '2026-11-28' });
      const body = await res.json();
      assert.deepStrictEqual(body.results, [{ media_type: 'movie', tmdb_id: 603 }]);
      res = await call('/health');
      assert.deepStrictEqual(await res.json(), { ok: true, titles: 1, generation: 'g1' });
      for (const bad of [{ q: 'x' }, { q: 5, media_type: 'movie' }, { q: 'x', media_type: 'movie', decade: 1995 }]) {
        assert.strictEqual((await call('/catalog/search', bad)).status, 400, JSON.stringify(bad));
      }
      assert.strictEqual((await call('/catalog/commit', { generation: 'nope' })).status, 400);
    } finally { server.close(); }
  });

  it('an index with nothing committed is unavailable (503), not an empty answer, so the caller falls back', async () => {
    const { server, call } = await start();
    const search = () => call('/catalog/search', { q: 'matrix', media_type: 'movie' });
    try {
      assert.strictEqual((await search()).status, 503, 'fresh volume');
      assert.strictEqual((await call('/health')).status, 200, 'the container stays healthy so it can be indexed');
      await call('/catalog/index', { generation: 'g1', docs: [doc(603, { title: 'The Matrix' })] });
      assert.strictEqual((await search()).status, 503, 'indexed, not committed');
      await call('/catalog/commit', { generation: 'g1' });
      assert.strictEqual((await search()).status, 200, 'committed');
      await call('/catalog/index', { generation: 'g2', docs: [doc(604, { title: 'Reloaded' })] });
      assert.strictEqual((await search()).status, 200, 'a later push keeps serving before its commit');
      db.exec('DELETE FROM catalog_titles');
      assert.strictEqual((await search()).status, 503, 'empty');
    } finally { server.close(); }
  });

  it('refuses to start without a long token', () => {
    for (const token of [undefined, '', 'short']) {
      assert.throws(() => createCatalogApp({ db, token }), /token/);
    }
  });
});

describe('container image', () => {
  // A named volume takes its owner from the image's directory; without one Docker makes it root's.
  it('creates the database directory, owned by the runtime user, before dropping to it', () => {
    const file = readFileSync(join(ROOT, 'docker', 'catalog-search.Dockerfile'), 'utf8').replace(/\\\n/g, ' ');
    const dir = dirname(file.match(/CDC_SEARCH_DB=(\S+)/)[1]);
    const lines = file.split('\n');
    const user = lines.findIndex(l => /^USER\s+node\b/.test(l));
    assert.ok(user > 0, 'runs as node');
    const before = lines.slice(0, user).filter(l => l.startsWith('RUN ')).join('\n');
    assert.match(before, new RegExp(`mkdir -p ${dir}\\b`));
    assert.match(before, new RegExp(`chown node:node ${dir}\\b`));
  });
});

const PERF = process.env.CDC_SEARCH_PERF === '1';
describe('timing on 40k titles (real MiniLM embedder and reranker)', { skip: !PERF && 'set CDC_SEARCH_PERF=1' }, () => {
  it('p95 under 200 ms', async () => {
    const { generateEmbedding } = await import('../src/embeddings/embed.js');
    const { scorePairs } = await import('../src/embeddings/rerank.js');
    const words = 'heist space zombie war love family robot detective school ocean alien ghost king city train dog'.split(' ');
    const genres = [[28, 'Action'], [35, 'Comedy'], [27, 'Horror'], [18, 'Drama'], [878, 'Science Fiction']];
    let seed = 8;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const docs = Array.from({ length: 40000 }, (_, i) => {
      const g = genres[Math.floor(rnd() * genres.length)];
      const w = () => words[Math.floor(rnd() * words.length)];
      const year = 1950 + Math.floor(rnd() * 76);
      return doc(i + 1, { media_type: i < 32000 ? 'movie' : 'tv', title: `${w()} ${w()} ${i}`, year,
        release_date: `${year}-06-01`, overview: `A ${w()} story about a ${w()} and a ${w()} in the ${w()}.`,
        genre_ids: [g[0]], genres: [g[1]], service_ids: rnd() < 0.3 ? [8] : [9], popularity: rnd() * 100,
        cast_names: ['Actor A', 'Actor B'] });
    });
    // Random vectors stand in for 40k real embeddings (embedding 40k docs here would take minutes); the query side is real.
    const rand = () => { const v = new Float32Array(D).map(() => rnd() - 0.5); const n = Math.hypot(...v); return v.map(x => x / n); };
    for (let i = 0; i < docs.length; i += MAX_BATCH) await upsertBatch(db, 'g1', docs.slice(i, i + MAX_BATCH), { embed: async () => rand() });
    commitGeneration(db, 'g1');
    const vectors = loadVectors(db);
    const queries = ['space movies from the 90s', 'that heist movie in italy', 'funny zombie', 'robot detective',
      'ghost train', 'sad war movie', 'family dog', 'alien city', 'king of the ocean', 'school love story'];
    const scopes = [scope(), scope({ services: [8] }), scope({ genre: 27, decade: 1990 }), scope({ media_type: 'tv' })];
    const deps = { embed: generateEmbedding, rerank: (q, p) => scorePairs('minilm-l6', q, p, { maxLength: 128, batchSize: 20 }) };
    await catalogSearch(db, vectors, 'warm up', scope(), {}, deps);
    const p95s = [];
    const retrieval = {};
    for (let run = 0; run < 5; run++) {
      const t = [];
      for (let i = 0; i < 25; i++) {
        const t0 = performance.now();
        const out = await catalogSearch(db, vectors, queries[i % queries.length], scopes[i % scopes.length], {}, deps);
        t.push(performance.now() - t0);
        retrieval[out.retrieval] = (retrieval[out.retrieval] || 0) + 1; // how often the rerank made its deadline
      }
      t.sort((a, b) => a - b);
      p95s.push(t[Math.ceil(t.length * 0.95) - 1]);
      console.log(`cdc-search timing run ${run + 1}: median ${t[12].toFixed(1)} ms, p95 ${p95s.at(-1).toFixed(1)} ms, max ${t.at(-1).toFixed(1)} ms`);
    }
    console.log(`cdc-search timing retrieval: ${JSON.stringify(retrieval)}`);
    assert.ok(Math.max(...p95s) < 200, `p95s ${p95s.map(x => x.toFixed(1)).join(', ')}`);
  });
});
