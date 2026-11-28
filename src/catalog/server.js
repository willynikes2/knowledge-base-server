// cdc-search HTTP API: search, index, commit and health only. Internal network; every route needs the shared token.
// No MCP, dashboard, vault, capture, classify or user accounts. Request bodies are never logged.
import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { getMeta } from './store.js';
import { upsertBatch, commitGeneration } from './index.js';
import { loadVectors, catalogSearch } from './search.js';

const MIN_TOKEN = 24;

export function createCatalogApp({ db, token, embed, rerank }) {
  if (typeof token !== 'string' || token.length < MIN_TOKEN) throw new Error(`a token of at least ${MIN_TOKEN} characters is required`);
  const expected = Buffer.from(token);
  let vectors = loadVectors(db);
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    const given = Buffer.from(String(req.get('x-cdc-search-token') || ''));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return res.status(401).json({ error: 'unauthorized' });
    next();
  });
  app.use(express.json({ limit: '20mb' }));

  const bad = (res, err) => res.status(400).json({ error: String(err.message || err).slice(0, 200) });

  app.get('/health', (req, res) => {
    res.json({ ok: true, titles: db.prepare('SELECT count(*) AS n FROM catalog_titles').get().n,
      generation: getMeta(db, 'generation') });
  });

  app.post('/catalog/search', async (req, res) => {
    // Nothing committed yet (switch-on, a lost volume) or nothing left: say unavailable, so the caller falls back.
    if (getMeta(db, 'generation') === null || !db.prepare('SELECT 1 FROM catalog_titles LIMIT 1').get()) {
      return res.status(503).json({ error: 'index not ready' });
    }
    const b = req.body || {};
    if (typeof b.q !== 'string' || b.q.length > 500) return bad(res, 'q must be text');
    const limit = b.limit === undefined ? 60 : b.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return bad(res, 'limit');
    const scope = { media_type: b.media_type, services: b.services, genre: b.genre, decade: b.decade, row: b.row,
      today: b.today ?? new Date().toISOString().slice(0, 10) };
    try {
      res.json(await catalogSearch(db, vectors, b.q, scope, { limit }, { embed, rerank }));
    } catch (err) {
      if (/^bad scope/.test(err.message)) return bad(res, err);
      res.status(500).json({ error: 'search failed' });
    }
  });

  app.post('/catalog/index', async (req, res) => {
    const b = req.body || {};
    try {
      res.json(await upsertBatch(db, b.generation, b.docs, { embed }));
    } catch (err) {
      if (/generation|batch/.test(err.message)) return bad(res, err);
      res.status(500).json({ error: 'index failed' });
    }
  });

  app.post('/catalog/commit', (req, res) => {
    const b = req.body || {};
    try {
      const out = commitGeneration(db, b.generation);
      vectors = loadVectors(db);
      res.json(out);
    } catch (err) {
      if (/under half/.test(err.message)) return res.status(409).json({ error: String(err.message).slice(0, 200) });
      if (/generation/.test(err.message)) return bad(res, err);
      res.status(500).json({ error: 'commit failed' });
    }
  });

  app.use((err, req, res, next) => { // a body that isn't JSON, or too large
    if (res.headersSent) return next(err);
    res.status(err.status === 413 ? 413 : 400).json({ error: 'bad request' });
  });
  return app;
}
