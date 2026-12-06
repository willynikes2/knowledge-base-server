import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import Database from 'better-sqlite3';
import { initSchema } from '../src/db.js';
import { SegmentKb, ANONYMIZED } from '../src/segments.js';

// cdc-cfjx (a): the CutDaCord meta KB. One database, one invisible segment per member. The handle for a segment is the ONLY way
// in, and it is bound to that segment when it is made, so nothing in a request or a model answer can name another one.

const A = 'member-aaaaaaaa-0001';
const B = 'member-bbbbbbbb-0002';
const fact = (title, over = {}) => ({ kind: 'play', ref: 'tmdb:1', actor: 'member', title, content: `${title} finished`, at: '2026-12-06T10:00:00Z', ...over });

describe('segment KB: isolation gate', () => {
  let db, kbs, a, b;
  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    kbs = new SegmentKb(db);
    a = kbs.forSegment(A);
    b = kbs.forSegment(B);
  });
  afterEach(() => db.close());

  it('search finds only the caller\'s own facts, same words in both segments', () => {
    a.ingest(fact('Wall Street'));
    b.ingest(fact('Wall Street', { ref: 'tmdb:99' }));
    b.ingest(fact('Billions only B', { ref: 'tmdb:2' }));
    assert.deepStrictEqual(a.search('wall street').map(r => r.ref), ['tmdb:1']);
    assert.deepStrictEqual(b.search('wall street').map(r => r.ref), ['tmdb:99']);
    assert.strictEqual(a.search('billions').length, 0);
    assert.strictEqual(b.search('billions').length, 1);
  });

  it('list, get, remove cannot reach another segment\'s rows, even by id', () => {
    const mine = a.ingest(fact('Mine'));
    const theirs = b.ingest(fact('Theirs', { ref: 'tmdb:5' }));
    assert.deepStrictEqual(a.list().map(r => r.title), ['Mine']);
    assert.strictEqual(a.get(theirs.id), null);
    assert.strictEqual(a.remove(theirs.id), 0);
    assert.strictEqual(b.get(theirs.id).title, 'Theirs');
    assert.strictEqual(a.remove(mine.id), 1);
    assert.strictEqual(a.list().length, 0);
  });

  it('the operator rows (no segment) are invisible to every handle', () => {
    db.prepare("INSERT INTO documents (title, content, doc_type) VALUES ('operator secret', 'operator secret body', 'note')").run();
    assert.strictEqual(a.search('operator').length, 0);
    assert.strictEqual(a.list().length, 0);
    assert.strictEqual(a.get(1), null);
  });

  it('a segment id that is empty, reserved or odd is refused before any query', () => {
    for (const bad of ['', ' ', 'operator', ANONYMIZED, 'a', 'x'.repeat(65), 'has space!', "evil'; DROP TABLE documents;--", null, undefined, 7, {}]) {
      assert.throws(() => kbs.forSegment(bad), /segment/i, `should refuse ${String(bad)}`);
    }
  });

  it('a query is data: FTS operators and quotes never widen the search', () => {
    b.ingest(fact('Secret of B'));
    a.ingest(fact('Something'));
    for (const q of ['*', '"', 'secret OR *', 'segment:member-bbbbbbbb-0002', 'title:secret', 'NEAR(secret)', "a' OR '1'='1"]) {
      assert.deepStrictEqual(a.search(q).filter(r => r.title !== 'Something'), [], q);
    }
  });

  it('a fact carries its provenance, and bad input is refused', () => {
    const row = a.ingest(fact('Billions', { kind: 'request', ref: 'job:7', actor: 'ai' }));
    const got = a.get(row.id);
    assert.deepStrictEqual([got.kind, got.ref, got.actor, got.at], ['request', 'job:7', 'ai', '2026-12-06T10:00:00Z']);
    assert.throws(() => a.ingest({ ...fact('x'), kind: '' }), /kind/);
    assert.throws(() => a.ingest({ ...fact('x'), title: '' }), /title/);
    assert.throws(() => a.ingest({ ...fact('x'), actor: 'someone' }), /actor/);
    assert.throws(() => a.ingest({ ...fact('x'), content: 'y'.repeat(20001) }), /content/);
  });

  it('the same fact twice is one row (append-only, idempotent on kind+ref+at)', () => {
    const first = a.ingest(fact('Wall Street'));
    const again = a.ingest(fact('Wall Street'));
    assert.strictEqual(again.id, first.id);
    assert.strictEqual(a.list().length, 1);
    b.ingest(fact('Wall Street'));
    assert.strictEqual(a.list().length, 1);
  });

  it('export returns only that segment; erase removes it with its embeddings and leaves the other untouched', () => {
    const x = a.ingest(fact('One'));
    a.ingest(fact('Two', { ref: 'tmdb:2' }));
    const y = b.ingest(fact('Other', { ref: 'tmdb:3' }));
    const blob = Buffer.alloc(8);
    db.prepare('INSERT INTO embeddings (document_id, chunk_index, chunk_text, embedding, dimensions) VALUES (?,0,?,?,2)').run(x.id, 'One', blob);
    db.prepare('INSERT INTO embeddings (document_id, chunk_index, chunk_text, embedding, dimensions) VALUES (?,0,?,?,2)').run(y.id, 'Other', blob);
    assert.deepStrictEqual(a.exportAll().map(r => r.title).sort(), ['One', 'Two']);
    assert.strictEqual(a.erase(), 2);
    assert.strictEqual(a.list().length, 0);
    assert.strictEqual(a.search('one').length, 0);
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM embeddings WHERE document_id = ?').get(x.id).c, 0);
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM embeddings WHERE document_id = ?').get(y.id).c, 1);
    assert.strictEqual(b.list().length, 1);
  });

  it('anonymize drops identifiers, free-text notes and the segment link, keeps title-level learning', () => {
    a.ingest(fact('Wall Street', { kind: 'play', ref: 'tmdb:1', actor: 'member' }));
    a.ingest(fact('Likes finance, my phone is 555', { kind: 'note', ref: 'note:1', actor: 'ai', content: 'private words', at: '2026-12-06T11:00:00Z' }));
    b.ingest(fact('Keep me', { ref: 'tmdb:3' }));
    const res = a.anonymize();
    assert.deepStrictEqual(res, { kept: 1, dropped: 1 });
    assert.strictEqual(a.list().length, 0);
    assert.strictEqual(a.search('wall').length, 0);
    const left = db.prepare('SELECT segment, title, content, source, tags FROM documents WHERE segment = ?').all(ANONYMIZED);
    assert.strictEqual(left.length, 1);
    assert.strictEqual(left[0].title, 'Wall Street');
    assert.ok(!JSON.stringify(left[0]).includes(A));
    assert.ok(!/member|ai|tmdb:1|actor/i.test(left[0].source + left[0].tags + left[0].content.replace(/Wall Street/g, '')));
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM documents WHERE title LIKE '%555%'").get().c, 0);
    assert.strictEqual(b.list().length, 1);
    assert.strictEqual(kbs.forSegment(B).search('keep').length, 1);
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM documents_fts WHERE documents_fts MATCH ?').get('"private"').c, 0);
  });
});

describe('segment schema + KB_DIR', () => {
  it('adds the segment column to an older documents table and keeps operator rows at the empty segment', () => {
    const legacy = new Database(':memory:');
    legacy.exec(`CREATE TABLE documents (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, content TEXT NOT NULL, source TEXT,
      doc_type TEXT NOT NULL, tags TEXT DEFAULT '', file_path TEXT, file_size INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      INSERT INTO documents (title, content, doc_type) VALUES ('old', 'old body', 'note');`);
    initSchema(legacy);
    assert.strictEqual(legacy.prepare('SELECT segment FROM documents').get().segment, '');
    initSchema(legacy);                                   // re-runnable
    legacy.close();
  });
});
