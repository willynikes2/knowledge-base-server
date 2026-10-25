import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import Database from 'better-sqlite3';
import { setDbForTesting } from '../src/db.js';
import { getToolDefinitions } from '../src/tools.js';
import { hybridSearch } from '../src/embeddings/search.js';
import { WITHHELD } from '../src/sensitivity.js';

describe('sensitive-note lock (owner D1/D2)', () => {
  let db;
  let tools;
  let secretId;
  let tagId;
  let plainId;
  before(() => {
    db = new Database(':memory:');
    setDbForTesting(db);
    const ins = db.prepare('INSERT INTO documents (title, content, doc_type, tags) VALUES (?, ?, ?, ?)');
    secretId = Number(ins.run('IPTV logins', 'line user: bob, password=SuperSecretValue123', 'note', '').lastInsertRowid);
    tagId = Number(ins.run('Bank notes', 'routing details here', 'note', 'finance, sensitive').lastInsertRowid);
    plainId = Number(ins.run('IPTV guide', 'how the guide works', 'note', '').lastInsertRowid);
    tools = Object.fromEntries(getToolDefinitions().map(t => [t.name, t]));
  });
  after(() => { setDbForTesting(null); db.close(); });

  const read = async (args) => JSON.parse((await tools.kb_read.handler(args)).content[0].text);

  it('kb_read withholds a credential note unless reveal_sensitive is true', async () => {
    const hidden = await read({ id: secretId });
    assert.strictEqual(hidden.content, WITHHELD);
    assert.strictEqual(hidden.sensitive, true);
    assert.strictEqual(hidden.title, 'IPTV logins', 'metadata stays visible');
    const shown = await read({ id: secretId, reveal_sensitive: true });
    assert.match(shown.content, /SuperSecretValue123/);
  });

  it('honours the manual sensitive tag', async () => {
    assert.strictEqual((await read({ id: tagId })).content, WITHHELD);
  });

  it('leaves ordinary notes untouched', async () => {
    assert.strictEqual((await read({ id: plainId })).content, 'how the guide works');
  });

  it('search results never carry a sensitive snippet', async () => {
    const out = await hybridSearch('IPTV', { limit: 5 }, {
      semantic: async () => [], rerankOn: false, supersedeOn: false,
    });
    const secret = out.find(r => r.id === secretId);
    assert.ok(secret, 'the note is still findable by title');
    assert.strictEqual(secret.snippet, WITHHELD);
    assert.ok(!JSON.stringify(out).includes('SuperSecretValue123'));
  });
});
