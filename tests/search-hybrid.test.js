import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import Database from 'better-sqlite3';
import { setDbForTesting } from '../src/db.js';
import { rrfFuse, hybridSearch, smartSearch, passageFor } from '../src/embeddings/search.js';
import { isSensitive } from '../src/sensitivity.js';
import { embedMissing } from '../src/embeddings/backfill.js';

const docs = {
  1: { id: 1, title: 'TorBox News reset', content: 'resetpw fixed the 482', tags: '' },
  2: { id: 2, title: 'IPTV egress', content: 'route over IPv6', tags: '' },
  3: { id: 3, title: 'Keys', content: 'api_key=0123456789abcdef0123456789abcdef', tags: '' },
};
const getDoc = (id) => docs[id];

describe('rrfFuse', () => {
  it('ranks items found by both lists above items found by one', () => {
    const fused = rrfFuse([[{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 3 }]]);
    assert.deepStrictEqual(fused.map(r => r.id), [2, 1, 3]);
  });
});

describe('hybridSearch', () => {
  const fts = () => [{ id: 1, title: 'TorBox News reset', snippet: 's1' }, { id: 2, title: 'IPTV egress', snippet: 's2' }];
  const semantic = async () => [{ document_id: 2, title: 'IPTV egress', score: 0.9 }];

  it('reranks the fused pool with the reranker scores', async () => {
    const rerank = async (q, passages) => passages.map(p => (p.startsWith('TorBox') ? 5 : 1));
    const out = await hybridSearch('torbox', { limit: 5 }, { fts, semantic, rerank, getDoc, rerankOn: true, supersedeOn: false, supersedeOn: false });
    assert.deepStrictEqual(out.map(r => r.id), [1, 2]);
    assert.strictEqual(out[0].retrieval, 'rrf+rerank');
    assert.strictEqual(out[0].snippet, 's1'); // FTS fields survive the merge
  });

  it('keeps the fused order when the reranker fails', async () => {
    const rerank = async () => { throw new Error('model missing'); };
    const out = await hybridSearch('iptv', { limit: 5 }, { fts, semantic, rerank, getDoc, rerankOn: true, supersedeOn: false, supersedeOn: false });
    assert.deepStrictEqual(out.map(r => r.id), [2, 1]);
    assert.strictEqual(out[0].retrieval, 'rrf');
  });

  it('falls back to FTS when semantic search fails', async () => {
    const out = await hybridSearch('x', { limit: 5 }, {
      fts, semantic: async () => { throw new Error('no embeddings'); }, getDoc, rerankOn: false, supersedeOn: false,
    });
    assert.deepStrictEqual(out.map(r => r.id), [1, 2]);
    assert.strictEqual(out[0].retrieval, 'fts');
  });

  it('never sends a sensitive body to the reranker', async () => {
    let seen = [];
    const rerank = async (q, passages) => { seen = passages; return passages.map(() => 0); };
    await hybridSearch('keys', { limit: 5 }, {
      fts: () => [{ id: 3, title: 'Keys' }, { id: 1, title: 'TorBox News reset' }],
      semantic: async () => [], rerank, getDoc, rerankOn: true, supersedeOn: false,
    });
    assert.ok(seen.includes('Keys'), 'sensitive doc is passed as its title only');
    assert.ok(!seen.some(p => p.includes('0123456789abcdef')), 'no secret text reaches the model');
  });
});

describe('isSensitive / passageFor', () => {
  it('flags credential shapes and the manual tag', () => {
    assert.strictEqual(isSensitive(docs[3]), true);
    assert.strictEqual(isSensitive({ title: 'x', content: 'plain notes', tags: 'sensitive, ops' }), true);
    assert.strictEqual(isSensitive(docs[1]), false);
  });
  it('limits the passage to title + 2000 chars of body', () => {
    const p = passageFor({ title: 'T', content: 'a'.repeat(5000), tags: '' });
    assert.strictEqual(p.length, 2 + 2000);
  });
});

describe('smartSearch', () => {
  let db;
  before(() => {
    db = new Database(':memory:');
    setDbForTesting(db);
    db.prepare("INSERT INTO documents (title, content, doc_type) VALUES ('TorBox News reset', 'resetpw fixed it', 'fix')").run();
  });
  after(() => { setDbForTesting(null); db.close(); });

  it('uses the KB server when it answers', async () => {
    process.env.KB_API_KEY_CLAUDE = 'test-key';
    const fetch = async (url, opts) => {
      assert.strictEqual(opts.headers['X-API-Key'], 'test-key');
      assert.match(String(url), /\/api\/v1\/search\/smart\?q=torbox/);
      return { ok: true, json: async () => ({ results: [{ id: 99, title: 'from server' }] }) };
    };
    const out = await smartSearch('torbox', { limit: 3 }, { local: false, fetch });
    assert.deepStrictEqual(out.map(r => r.id), [99]);
  });

  it('falls back to local FTS when the server is down', async () => {
    process.env.KB_API_KEY_CLAUDE = 'test-key';
    const fetch = async () => { throw new Error('ECONNREFUSED'); };
    const out = await smartSearch('torbox', { limit: 3 }, { local: false, fetch });
    assert.strictEqual(out[0].title, 'TorBox News reset');
    assert.strictEqual(out[0].retrieval, 'fts-fallback');
  });

  it('KB_SEARCH_MODE=fts restores plain full-text search', async () => {
    process.env.KB_SEARCH_MODE = 'fts';
    try {
      const out = await smartSearch('torbox', { limit: 3 }, { local: true });
      assert.strictEqual(out[0].retrieval, 'fts-fallback');
    } finally {
      delete process.env.KB_SEARCH_MODE;
    }
  });
});

describe('embedMissing', () => {
  let db;
  before(() => {
    db = new Database(':memory:');
    setDbForTesting(db);
  });
  after(() => { setDbForTesting(null); db.close(); });

  it('embeds documents without an embedding, once, and re-embeds after an update', async () => {
    db.prepare("INSERT INTO documents (title, content, doc_type) VALUES ('a', 'alpha', 'note')").run();
    db.prepare("INSERT INTO documents (title, content, doc_type) VALUES ('b', 'beta', 'note')").run();
    let calls = 0;
    const embed = async () => { calls++; return new Float32Array([0.1, 0.2, 0.3]); };

    assert.strictEqual((await embedMissing({ embed })).embedded, 2);
    assert.strictEqual((await embedMissing({ embed })).embedded, 0, 'nothing left to do');
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM embeddings').get().c, 2);

    db.prepare("UPDATE documents SET content = 'alpha two', updated_at = datetime('now', '+1 minute') WHERE title = 'a'").run();
    assert.strictEqual((await embedMissing({ embed })).embedded, 1);
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM embeddings').get().c, 2, 'replaced, not duplicated');
    assert.strictEqual(calls, 3);
  });
});
