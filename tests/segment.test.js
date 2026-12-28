import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import Database from 'better-sqlite3';
import { initSchema } from '../src/db.js';
import { createSegmentStore, assertSegment } from '../src/segment.js';

// cdc-cfjx (a): the two-segment isolation gate (0mby S2). Same words in two segments, zero cross-hits on
// search, embeddings, list, get and delete. A call with no (or a reserved) segment gets no answer.

// Deterministic fake embedder: a unit vector per known word, so no model load in tests.
const WORDS = ['billions', 'wallstreet', 'cooking', 'jazz'];
const embed = async (text) => {
  const v = new Float32Array(WORDS.length);
  WORDS.forEach((w, i) => { if (text.toLowerCase().includes(w)) v[i] = 1; });
  const n = Math.hypot(...v) || 1;
  return v.map(x => x / n);
};

describe('segment isolation gate', () => {
  let db, store, a, b;

  before(async () => {
    db = new Database(':memory:');
    initSchema(db);
    store = createSegmentStore(db, { embed }); // built on a clean DB: the guard runs here, once, at startup
    a = store.forSegment('member-a');
    b = store.forSegment('member-b');
    // identical words in both segments
    await a.insert({ title: 'Billions season 2', content: 'billions wallstreet watched', doc_type: 'play', tags: 'tv' });
    await b.insert({ title: 'Billions season 2', content: 'billions wallstreet watched', doc_type: 'play', tags: 'tv' });
    await b.insert({ title: 'Jazz night', content: 'jazz only member b', doc_type: 'play', tags: 'music' });
    // an operator row (segment '') that no member may ever see
    db.prepare("INSERT INTO documents (title, content, doc_type, tags) VALUES ('Operator Billions secret','billions operator only','note','ops')").run();
  });

  after(() => db.close());

  it('documents get a segment column; old rows default to the operator segment', () => {
    const cols = db.prepare('PRAGMA table_info(documents)').all().map(c => c.name);
    assert.ok(cols.includes('segment'));
    const op = db.prepare("SELECT segment FROM documents WHERE title = 'Operator Billions secret'").get();
    assert.strictEqual(op.segment, '');
  });

  it('migrates an older documents table that has no segment column', () => {
    const old = new Database(':memory:');
    old.exec(`CREATE TABLE documents (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, content TEXT NOT NULL,
      source TEXT, doc_type TEXT NOT NULL, tags TEXT DEFAULT '', file_path TEXT, file_size INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      INSERT INTO documents (title, content, doc_type) VALUES ('legacy','legacy body','note');`);
    initSchema(old);
    assert.strictEqual(old.prepare('SELECT segment FROM documents').get().segment, '');
    old.close();
  });

  it('keyword search returns only the caller\'s own rows', () => {
    const ra = a.search('billions');
    const rb = b.search('billions');
    assert.strictEqual(ra.length, 1);
    assert.strictEqual(rb.length, 1);
    assert.notStrictEqual(ra[0].id, rb[0].id);
    assert.ok(ra.every(r => !/operator/i.test(r.title)));
    assert.ok(rb.every(r => !/operator/i.test(r.title)));
    assert.strictEqual(a.search('jazz').length, 0, 'a must not see b\'s jazz row');
    assert.strictEqual(b.search('jazz').length, 1);
  });

  it('semantic search returns only the caller\'s own rows', async () => {
    const ra = await a.semanticSearch('billions');
    const rb = await b.semanticSearch('billions');
    assert.strictEqual(ra.length, 1);
    assert.strictEqual(rb.length, 1);
    assert.notStrictEqual(ra[0].document_id, rb[0].document_id);
    assert.strictEqual((await a.semanticSearch('jazz')).length, 0);
    const bj = await b.semanticSearch('jazz');
    assert.strictEqual(bj[0].title, 'Jazz night');
  });

  it('list and get are scoped; a foreign id is "not found"', () => {
    const la = a.list();
    assert.strictEqual(la.length, 1);
    assert.strictEqual(b.list().length, 2);
    const bId = b.list()[0].id;
    assert.strictEqual(a.get(bId), null);
    assert.ok(b.get(bId));
    const opId = db.prepare("SELECT id FROM documents WHERE segment = ''").get().id;
    assert.strictEqual(a.get(opId), null);
    assert.strictEqual(b.get(opId), null);
  });

  it('delete cannot reach another segment or the operator rows', () => {
    const bId = b.list()[0].id;
    const opId = db.prepare("SELECT id FROM documents WHERE segment = ''").get().id;
    assert.strictEqual(a.delete(bId), false);
    assert.strictEqual(a.delete(opId), false);
    assert.ok(db.prepare('SELECT 1 FROM documents WHERE id = ?').get(bId));
    assert.ok(db.prepare('SELECT 1 FROM documents WHERE id = ?').get(opId));
  });

  it('an embedding cannot be attached to a row in another segment', async () => {
    const bId = b.list()[0].id;
    await assert.rejects(async () => a.addEmbedding(bId, 'x', await embed('billions')), /not in segment/i);
  });

  it('segment value comes from the store only: the document body cannot choose it', async () => {
    const r = await a.insert({ title: 'sneaky', content: 'x', doc_type: 'note', segment: 'member-b' });
    assert.strictEqual(db.prepare('SELECT segment FROM documents WHERE id = ?').get(r.id).segment, 'member-a');
  });

  it('delete removes the member\'s own row (and its embeddings), nothing else', () => {
    const own = a.list().find(d => d.title === 'sneaky');
    assert.strictEqual(a.delete(own.id), true);
    assert.strictEqual(a.get(own.id), null);
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM embeddings WHERE document_id = ?').get(own.id).c, 0);
    assert.strictEqual(b.list().length, 2);
  });

  it('no segment, an empty one or a reserved one gets no store at all', () => {
    for (const bad of [undefined, null, '', ' ', 'operator', 'OPERATOR', 'a/b', 'x'.repeat(65), 42, {}]) {
      assert.throws(() => store.forSegment(bad), /segment/i, `should refuse ${JSON.stringify(bad)}`);
      assert.throws(() => assertSegment(bad), /segment/i);
    }
  });

  it('a hostile FTS query in one segment cannot widen to another', () => {
    for (const q of ['billions OR jazz', '*', 'billions" OR "jazz', 'segment:member-b', 'NEAR(billions jazz)']) {
      let rows = [];
      try { rows = a.search(q); } catch { /* a refused query is also fine */ }
      assert.ok(rows.every(r => !/jazz|operator/i.test(r.title)), `leak on ${q}`);
    }
  });

  it('the module offers no way around the guard (no override option or flag in the source)', async () => {
    const src = await (await import('node:fs/promises')).readFile(new URL('../src/segment.js', import.meta.url), 'utf8');
    assert.ok(!/allowOperatorRows/.test(src), 'override option must not exist');
  });

  it('refuses to open on a DB that already holds operator rows (the meta KB is its own instance)', () => {
    assert.throws(() => createSegmentStore(db, { embed }), /operator rows/);
    // the production factory has no override: any option a caller passes is ignored, the guard still refuses
    for (const opt of [{ allowOperatorRows: true }, { allowOperatorRows: 1 }, { allowOperatorRows: 'yes' }, { force: true }]) {
      assert.throws(() => createSegmentStore(db, { embed, ...opt }), /operator rows/, JSON.stringify(opt));
    }
    const fresh = new Database(':memory:'); initSchema(fresh);
    assert.doesNotThrow(() => createSegmentStore(fresh, { embed }));
    fresh.close();
  });
});
