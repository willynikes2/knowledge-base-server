import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import Database from 'better-sqlite3';
import { setDbForTesting, searchDocuments } from '../src/db.js';
import { mkdtempSync, writeFileSync, symlinkSync, mkdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { indexCode, eligible, embedCodeChunks, readRepoFile, looksSecret } from '../src/code/indexer.js';
import { codeFts, codeSearch, smartCodeSearch } from '../src/code/search.js';

const repo = { name: 'demo', dir: '/nonexistent/demo' };
let files;
const deps = {
  listFiles: () => Object.keys(files),
  readFile: (dir, rel) => files[rel],
};

describe('eligible', () => {
  it('takes source files and skips secrets, config, data and dependencies', () => {
    assert.ok(eligible('src/search.js'));
    assert.ok(eligible('tools/run.py'));
    assert.ok(!eligible('.env'));
    assert.ok(!eligible('config/app.yml'));
    assert.ok(!eligible('data/x.py'));
    assert.ok(!eligible('node_modules/a/index.js'));
    assert.ok(!eligible('server.pem'));
    assert.ok(!eligible('README.md'));
    assert.ok(!eligible('docker-compose.yml'), 'config formats are not indexed');
    assert.ok(!eligible('schema.sql'));
  });
  it('flags credential literals in every common shape and leaves lookups alone', () => {
    for (const t of ['DB_PASSWORD = "hunter2hunter"', '"api_key": "abcdef123456"', 'export TOKEN=abcd1234efgh',
      'X_API_KEY=supersecretvalue', 'auth: "Basic dXNlcjpwYXNzd29yZA=="', 'client_secret="0123456789ab"']) {
      assert.ok(looksSecret(t), `should flag: ${t}`);
    }
    for (const t of ['password = os.environ.get(name)', 'token = request.headers.get(x)', 'const apiKey = process.env.KB_API_KEY_CLAUDE;',
      'secret = settings.secret_key', 'export TOKEN=${TOKEN_FROM_VAULT}', 'auth = make_auth(user)',
      'const tokenizer = AutoTokenizer.from_pretrained(id)']) {
      assert.ok(!looksSecret(t), `should not flag: ${t}`);
    }
  });
  it('flags DSN credentials and password assignments', () => {
    assert.ok(looksSecret('DB = "postgres://app:hunter22@db:5432/x"'));
    assert.ok(looksSecret('password: "s3cretvalue"'), 'quoted literal in an object/dict');
    assert.ok(!looksSecret('password: s3cretVar'), 'unquoted word after ":" in code is a variable (YAML is not indexed)');
    assert.ok(!looksSecret('password = os.environ.get(name)'), 'a variable reference is not a secret');
    assert.ok(!looksSecret('def rotate(user):\n    return user'));
  });
  it('reads only regular files inside the repo, never symlinks', () => {
    const root = mkdtempSync(join(tmpdir(), 'kbcode-'));
    const outside = mkdtempSync(join(tmpdir(), 'kbout-'));
    writeFileSync(join(outside, 'secret.py'), 'x = 1\n');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'ok.py'), 'def ok():\n    pass\n');
    symlinkSync(join(outside, 'secret.py'), join(root, 'src', 'link.py'));
    assert.ok(readRepoFile(root, 'src/ok.py').includes('def ok'));
    assert.strictEqual(readRepoFile(root, 'src/link.py'), null);
  });
});

describe('indexCode', () => {
  let db;
  before(() => { db = new Database(':memory:'); setDbForTesting(db); });
  after(() => { setDbForTesting(null); db.close(); });

  it('indexes chunks once, re-indexes only changed files, and drops deleted files', () => {
    files = {
      'src/a.py': 'def reset_password(user):\n    return "ok"\n\ndef other():\n    pass\n',
      'src/b.js': 'export function scrubSecrets(text) {\n  return text;\n}\n',
    };
    const r1 = indexCode({ repos: [repo], deps });
    assert.strictEqual(r1.files_changed, 2);
    const titles = db.prepare('SELECT title FROM code_chunks ORDER BY title').all().map(r => r.title);
    assert.ok(titles.some(t => t.startsWith('demo/src/a.py:def reset_password')), titles.join(' | '));

    assert.strictEqual(indexCode({ repos: [repo], deps }).files_changed, 0, 'unchanged files are skipped');

    files['src/b.js'] = 'export function scrubSecretsV2(text) {\n  return text.trim();\n}\n';
    delete files['src/a.py'];
    const r3 = indexCode({ repos: [repo], deps });
    assert.strictEqual(r3.files_changed, 1);
    assert.strictEqual(r3.files_removed, 1);
    const paths = db.prepare('SELECT DISTINCT file_path FROM code_chunks').all().map(r => r.file_path);
    assert.deepStrictEqual(paths, ['demo/src/b.js']);
    assert.strictEqual(codeFts('reset_password').length, 0, 'deleted file is gone from the code FTS index');
  });

  it('never stores a chunk that looks like it holds a secret', () => {
    files = { 'src/keys.py': 'def connect():\n    key = "sk-0123456789abcdefghijABCDEFGHIJ"\n    return key\n\ndef use():\n    pass\n' };
    const r = indexCode({ repos: [repo], deps });
    assert.strictEqual(r.files_skipped_sensitive, 1, 'the whole file is skipped before chunking');
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM code_chunks WHERE content LIKE '%sk-0123456789%'").get().c, 0);
  });

  it('keeps code out of the documents table entirely, so note search cannot change', () => {
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM documents').get().c, 0);
    db.prepare("INSERT INTO documents (title, content, doc_type) VALUES ('use note', 'how we use the thing', 'note')").run();
    const notes = searchDocuments('use', 20);
    assert.deepStrictEqual(notes.map(r => r.title), ['use note']);
  });

  it('skips a whole file when a secret would straddle chunk boundaries', () => {
    files = { 'src/split.js': 'export function a() {\n  const token =\n' + '  1;\n'.repeat(130) + '}\nconst k = "Bearer abcdefghijklmnopqrstuvwxyz0123";\n' };
    const r = indexCode({ repos: [repo], deps });
    assert.strictEqual(r.files_skipped_sensitive, 1);
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM code_chunks WHERE file_path = 'demo/src/split.js'").get().c, 0);
  });

  it('embeds chunks once and removes embeddings with their chunks', async () => {
    files = { 'src/c.js': 'export function alpha() {\n  return 1;\n}\n' };
    indexCode({ repos: [repo], deps });
    const embed = async () => new Float32Array([0.1, 0.2]);
    const first = await embedCodeChunks({ embed });
    assert.ok(first.embedded >= 1);
    assert.strictEqual((await embedCodeChunks({ embed })).embedded, 0);
    files = {};
    indexCode({ repos: [repo], deps });
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM code_embeddings').get().c, 0);
  });
});

describe('codeSearch', () => {
  it('reranks the fused pool and keeps fused order when the reranker fails', async () => {
    const fts = () => [{ id: 1, title: 'a.py:def reset' }, { id: 2, title: 'b.js:scrub' }];
    const semantic = async () => [{ id: 2, title: 'b.js:scrub', score: 0.9 }];
    const getChunk = (id) => ({ content: id === 1 ? 'reset password code' : 'scrub code' });
    const up = await codeSearch('reset', { limit: 5 }, { fts, semantic, getChunk, rerankOn: true, rerank: async (q, p) => p.map(x => (x.startsWith('reset') ? 3 : 1)) });
    assert.deepStrictEqual(up.map(r => r.id), [1, 2]);
    const down = await codeSearch('reset', { limit: 5 }, { fts, semantic, getChunk, rerankOn: true, rerank: async () => { throw new Error('x'); } });
    assert.deepStrictEqual(down.map(r => r.id), [2, 1]);
    assert.strictEqual(down[0].retrieval, 'rrf');
  });

  it('agents fall back to keyword code search when the KB server is down', async () => {
    const db = new Database(':memory:');
    setDbForTesting(db);
    files = { 'src/d.py': 'def rotate_tv_login(user):\n    return user\n' };
    indexCode({ repos: [repo], deps });
    process.env.KB_API_KEY_CLAUDE = 'k';
    const out = await smartCodeSearch('rotate_tv_login', { limit: 3 }, { local: false, fetch: async () => { throw new Error('down'); } });
    assert.ok(out.length && out[0].retrieval === 'fts-fallback' && out[0].file_path === 'demo/src/d.py');
    setDbForTesting(null);
    db.close();
  });
});
