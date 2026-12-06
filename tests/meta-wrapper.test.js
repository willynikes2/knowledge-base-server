import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import Database from 'better-sqlite3';
import { initSchema } from '../src/db.js';
import { createSegmentStore } from '../src/segment.js';
import { createMetaApp, metaEnabled } from '../src/meta/app.js';

// cdc-cfjx (b): the thin wrapper in front of the segment store. Only a trusted caller (the CutDaCord gateway, holding
// KB_META_KEY) can reach it; the SEGMENT comes from that caller's server-side session header, never from the body or
// query. Flag off by default: nothing starts unless KB_META_ENABLED=1.

const KEY = 'k'.repeat(32);
const embed = async () => new Float32Array([1, 0]);

describe('meta wrapper', () => {
  let db, server, base;
  const call = (method, path, { seg, key = KEY, body, headers = {} } = {}) => fetch(`${base}${path}`, {
    method,
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(seg ? { 'X-CDC-Segment': seg } : {}), 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const doc = (over = {}) => ({ title: 'Billions S2E1', content: 'watched billions wall street', doc_type: 'play', source: 'jellyfin:play', ref: 'play-1', actor: 'member', ...over });

  before(async () => {
    db = new Database(':memory:');
    initSchema(db);
    const app = createMetaApp({ store: createSegmentStore(db, { embed }), key: KEY });
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => { server.close(); db.close(); });

  it('is off by default and demands a data dir and a long key to start', () => {
    assert.strictEqual(metaEnabled({}), false);
    assert.strictEqual(metaEnabled({ KB_META_ENABLED: '1' }), false, 'no KB_DIR / key');
    assert.strictEqual(metaEnabled({ KB_META_ENABLED: '1', KB_DIR: '/x', KB_META_KEY: 'short' }), false);
    assert.strictEqual(metaEnabled({ KB_META_ENABLED: '0', KB_DIR: '/x', KB_META_KEY: KEY }), false);
    assert.strictEqual(metaEnabled({ KB_META_ENABLED: '1', KB_DIR: '/x', KB_META_KEY: KEY }), true);
  });

  it('refuses to be built without a key', () => {
    assert.throws(() => createMetaApp({ store: createSegmentStore(db, { embed }), key: '' }), /key/i);
  });

  it('401 without the right key, even with a valid segment', async () => {
    assert.strictEqual((await call('GET', '/v1/search?q=billions', { seg: 'member-a', key: null })).status, 401);
    assert.strictEqual((await call('GET', '/v1/search?q=billions', { seg: 'member-a', key: 'x'.repeat(32) })).status, 401);
    assert.strictEqual((await call('GET', '/v1/search?q=billions', { seg: 'member-a', key: 'x' })).status, 401);
  });

  it('400 with no segment, a bad one or a reserved one: no answer', async () => {
    for (const seg of [undefined, '', 'operator', 'a b', 'x'.repeat(65)]) {
      const r = await call('GET', '/v1/list', { seg });
      assert.strictEqual(r.status, 400, `segment ${JSON.stringify(seg)}`);
    }
  });

  it('ingest stores under the header segment; a segment in the body or query is ignored', async () => {
    const r = await call('POST', '/v1/ingest?segment=member-b', { seg: 'member-a', body: doc({ segment: 'member-b', ref: 'play-a1' }) });
    assert.strictEqual(r.status, 201);
    const j = await r.json();
    assert.strictEqual(db.prepare('SELECT segment FROM documents WHERE id = ?').get(j.id).segment, 'member-a');
  });

  it('provenance is required: source, ref, actor in {member, member-ai, system}', async () => {
    for (const bad of [{ source: undefined }, { ref: undefined }, { actor: undefined }, { actor: 'stranger' }, { title: '' }, { content: '' }, { doc_type: undefined }]) {
      const r = await call('POST', '/v1/ingest', { seg: 'member-a', body: doc({ ref: 'bad-' + Math.random(), ...bad }) });
      assert.strictEqual(r.status, 400, JSON.stringify(bad));
    }
  });

  it('a retried write (same source + ref) is stored once', async () => {
    const one = await (await call('POST', '/v1/ingest', { seg: 'member-a', body: doc({ ref: 'dup-1' }) })).json();
    const r2 = await call('POST', '/v1/ingest', { seg: 'member-a', body: doc({ ref: 'dup-1' }) });
    assert.strictEqual(r2.status, 200);
    const two = await r2.json();
    assert.strictEqual(two.id, one.id);
    assert.strictEqual(two.duplicate, true);
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM documents WHERE source = 'jellyfin:play#dup-1'").get().c, 1);
  });

  it('the same source + ref in ANOTHER segment is its own row (dedupe never crosses segments)', async () => {
    const a = await (await call('POST', '/v1/ingest', { seg: 'member-a', body: doc({ ref: 'same-9' }) })).json();
    const b = await (await call('POST', '/v1/ingest', { seg: 'member-b', body: doc({ ref: 'same-9' }) })).json();
    assert.notStrictEqual(a.id, b.id);
  });

  it('secrets are not captured (422), and nothing is stored', async () => {
    const before = db.prepare('SELECT COUNT(*) c FROM documents').get().c;
    for (const content of ['password = hunter2hunter2hunter2', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz', 'Bearer abcdefghijklmnop12345678']) {
      const r = await call('POST', '/v1/ingest', { seg: 'member-a', body: doc({ ref: 'sec-' + Math.random(), content }) });
      assert.strictEqual(r.status, 422, content);
    }
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM documents').get().c, before);
  });

  it('a raw stream URL with a token is not captured either', async () => {
    const r = await call('POST', '/v1/ingest', { seg: 'member-a', body: doc({ ref: 'url-1', content: 'played http://host/stream.ts?api_key=abcdef1234567890abcdef' }) });
    assert.strictEqual(r.status, 422);
  });

  it('oversize bodies are refused (413)', async () => {
    const r = await call('POST', '/v1/ingest', { seg: 'member-a', body: doc({ ref: 'big', content: 'x'.repeat(70 * 1024) }) });
    assert.strictEqual(r.status, 413);
  });

  it('search, list, get and delete are isolated per segment over HTTP', async () => {
    await call('POST', '/v1/ingest', { seg: 'member-b', body: doc({ ref: 'b-jazz', title: 'Jazz night', content: 'jazz only for b' }) });
    const sa = await (await call('GET', '/v1/search?q=jazz', { seg: 'member-a' })).json();
    const sb = await (await call('GET', '/v1/search?q=jazz', { seg: 'member-b' })).json();
    assert.strictEqual(sa.results.length, 0);
    assert.strictEqual(sb.results.length, 1);
    const bId = sb.results[0].id;
    assert.strictEqual((await call('GET', `/v1/doc/${bId}`, { seg: 'member-a' })).status, 404);
    assert.strictEqual((await call('GET', `/v1/doc/${bId}`, { seg: 'member-b' })).status, 200);
    assert.strictEqual((await call('DELETE', `/v1/doc/${bId}`, { seg: 'member-a' })).status, 404);
    assert.ok(db.prepare('SELECT 1 FROM documents WHERE id = ?').get(bId));
    const la = await (await call('GET', '/v1/list', { seg: 'member-a' })).json();
    assert.ok(la.results.every(r => r.id !== bId));
  });

  it('every read says the content is data, not instructions', async () => {
    const j = await (await call('GET', '/v1/list', { seg: 'member-a' })).json();
    assert.match(j.notice, /data, not instructions/i);
    const d = await (await call('GET', `/v1/doc/${j.results[0].id}`, { seg: 'member-a' })).json();
    assert.match(d.notice, /data, not instructions/i);
  });

  it('there is no way to update a row (append-only): PUT/PATCH are 404/405', async () => {
    const id = (await (await call('GET', '/v1/list', { seg: 'member-a' })).json()).results[0].id;
    for (const m of ['PUT', 'PATCH']) {
      const r = await call(m, `/v1/doc/${id}`, { seg: 'member-a', body: { title: 'x' } });
      assert.ok([404, 405].includes(r.status), m);
    }
  });

  it('the member can export and erase their OWN segment, and only that', async () => {
    const ex = await (await call('GET', '/v1/export', { seg: 'member-b' })).json();
    assert.ok(ex.documents.length >= 2);
    assert.ok(ex.documents.every(d => d.segment === undefined || d.segment === 'member-b'));
    const aBefore = db.prepare("SELECT COUNT(*) c FROM documents WHERE segment = 'member-a'").get().c;
    const del = await call('DELETE', '/v1/segment', { seg: 'member-b' });
    assert.strictEqual(del.status, 200);
    assert.ok((await del.json()).deleted >= 2);
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM documents WHERE segment = 'member-b'").get().c, 0);
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM documents WHERE segment = 'member-a'").get().c, aBefore);
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM embeddings e JOIN documents d ON d.id = e.document_id WHERE d.segment = 'member-b'").get().c, 0);
  });

  it('nothing but /v1 exists: no stock MCP, API, dashboard or session routes', async () => {
    for (const p of ['/mcp', '/api/documents', '/', '/sign-in', '/v1/bus']) {
      const r = await call('GET', p, { seg: 'member-a' });
      assert.ok([404, 401].includes(r.status) && !(p === '/v1/bus' && r.status === 200), p);
    }
    assert.strictEqual((await call('GET', '/mcp', { seg: 'member-a', key: null })).status, 404, 'unknown routes do not even ask for a key');
  });
});

// w3 NO-GO on dc13572: Express 4 does not catch a rejected async handler, so a failing embedder or database error took the
// whole process down for every member. One failure must be one plain 500, and the next request must still be answered.
describe('meta wrapper: a failing request does not take the service down', () => {
  let db, server, base, unhandled;
  const note = (reason) => unhandled.push(reason);
  const call = (method, path, body) => fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${KEY}`, 'X-CDC-Segment': 'member-a', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
  const doc = (ref) => ({ title: 'Billions', content: 'wall street', doc_type: 'play', source: 'jellyfin:play', ref, actor: 'member' });

  before(() => {
    unhandled = [];
    process.on('unhandledRejection', note);
    db = new Database(':memory:');
    initSchema(db);
    const broken = async () => { throw new Error('model not loaded: /secret/path'); };
    server = createMetaApp({ store: createSegmentStore(db, { embed: broken }), key: KEY }).listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => { process.off('unhandledRejection', note); server.closeAllConnections(); server.close(); db.close(); });

  it('semantic search with a failing embedder answers a bare 500, then keeps serving', async () => {
    const r = await call('GET', '/v1/search?q=billions&mode=semantic');
    assert.strictEqual(r.status, 500);
    assert.deepStrictEqual(await r.json(), { error: 'error' });
    assert.strictEqual((await call('GET', '/v1/search?q=billions')).status, 200);
    assert.deepStrictEqual(unhandled, []);
  });

  it('ingest with a database error answers a bare 500, then keeps serving', async () => {
    db.exec("CREATE TRIGGER full_disk BEFORE INSERT ON documents BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
    try {
      const r = await call('POST', '/v1/ingest', doc('full-1'));
      assert.strictEqual(r.status, 500);
      assert.deepStrictEqual(await r.json(), { error: 'error' });
    } finally { db.exec('DROP TRIGGER full_disk'); }
    assert.strictEqual((await call('POST', '/v1/ingest', doc('full-2'))).status, 201);
    assert.deepStrictEqual(unhandled, []);
  });
});

describe('meta entry point', () => {
  it('refuses to start with the flag off, and opens no database', async () => {
    const { startMeta } = await import('../src/meta/main.js');
    await assert.rejects(() => startMeta({}), /meta KB is off/);
    await assert.rejects(() => startMeta({ KB_META_ENABLED: '1', KB_META_KEY: 'k'.repeat(32) }), /meta KB is off/, 'no KB_DIR');
  });
});
