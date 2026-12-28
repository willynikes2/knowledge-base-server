// Code index: git-tracked source files from allow-listed repos, split into chunks, kept in their OWN tables
// (code_chunks, code_fts, code_embeddings). Code never enters `documents`, so note search, its FTS statistics,
// kb_list, exports and the vault sync are untouched. Re-indexes a file only when its content changes; removes
// chunks of deleted files; never stores a chunk that looks like it holds a secret.
import { execFileSync } from 'child_process';
import { readFileSync, lstatSync, realpathSync } from 'fs';
import { createHash } from 'crypto';
import { join, dirname, sep } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import { getDb } from '../db.js';
import { hasStrongSecret } from '../sensitivity.js';

const HERE = dirname(fileURLToPath(import.meta.url));

// name shown in paths -> git work tree. Override with KB_CODE_REPOS="name=/abs/path,name2=/abs/path2".
export function codeRepos() {
  if (process.env.KB_CODE_REPOS) {
    return process.env.KB_CODE_REPOS.split(',').map((p) => p.split('=')).map(([name, dir]) => ({ name, dir }));
  }
  const h = homedir();
  return [
    { name: 'knowledge-base-server', dir: join(h, 'knowledge-base-server') },
    { name: 'presient-harness-pack', dir: join(h, 'presient-harness-pack') },
    { name: 'invisible-arr', dir: join(h, 'Automated-ai-media-center-', 'invisible-arr') },
  ];
}

// Source code only: config formats (yml, toml, sql, env) often carry inline credentials, so they are not indexed.
const CODE_EXT = /\.(py|js|mjs|cjs|ts|tsx|jsx|sh|bash)$/;
const SKIP = /(^|\/)(\.env[^/]*|[^/]*secret[^/]*|[^/]*\.(key|pem|db|sqlite3?)|credentials[^/]*)$|(^|\/)(config|data|node_modules|\.git|\.superpowers|\.claude)\//i;
const MAX_BYTES = 1024 * 1024;

// Secret shapes for code: the strong patterns shared with notes (vendor keys, private keys, bearer tokens),
// plus DSN userinfo and credential names assigned a QUOTED literal. Variable lookups such as
// `password = os.environ.get(name)` are ordinary code and must not hide a whole file.
const DSN_USERINFO = /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i; // scheme://user:pass@host
const BASIC_AUTH = /\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}/;             // Authorization: Basic <base64 user:pass>

// name (any prefix like DB_ / "x-"), optional quotes around it, then = or : and a value of 8+ chars.
const CRED_ASSIGN = /(?:^|[^A-Za-z0-9])["']?((?:[A-Za-z0-9]*[_-])?(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|auth|x-api-key))["']?\W{0,4}?[:=]\s*(["'`]?)([^\s"'`,;)}\]]{8,})/gi;
const SHELL_ASSIGN = /^\s*(export\s+)?[A-Za-z_][A-Za-z0-9_]*=/; // NAME=value on its own line: value is a literal

// A right-hand side that reads a value instead of holding one: identifiers, member/call/index access,
// env lookups, template or shell substitutions.
function isLookup(rhs, line) {
  if (/^[$`]|^\$\{|^\$\(/.test(rhs)) return true;
  if (SHELL_ASSIGN.test(line)) return false;
  return /^[A-Za-z_$][\w$]*([.(\[]|$)/.test(rhs);
}

export function looksSecret(text) {
  if (hasStrongSecret(text) || DSN_USERINFO.test(text) || BASIC_AUTH.test(text)) return true;
  for (const line of String(text).split('\n')) {
    for (const m of line.matchAll(CRED_ASSIGN)) {
      const quoted = m[2] !== '';
      const rhs = m[3];
      if (quoted || !isLookup(rhs, line)) return true;
    }
  }
  return false;
}

// Read only regular files whose real path stays inside the repo (never follow symlinks out of it).
export function readRepoFile(repoDir, rel) {
  const abs = join(repoDir, rel);
  const st = lstatSync(abs);
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_BYTES) return null;
  const root = realpathSync(repoDir);
  const real = realpathSync(abs);
  if (real !== root && !real.startsWith(root + sep)) return null;
  return readFileSync(real, 'utf8');
}

export function eligible(relPath) {
  return CODE_EXT.test(relPath) && !SKIP.test(relPath);
}

export function ensureCodeSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS code_files (
      path TEXT PRIMARY KEY, content_hash TEXT NOT NULL, chunks INTEGER NOT NULL,
      indexed_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS code_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL, symbol TEXT, start_line INTEGER, end_line INTEGER,
      title TEXT NOT NULL, content TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_code_chunks_file ON code_chunks(file_path);
    CREATE TABLE IF NOT EXISTS code_embeddings (
      chunk_id INTEGER PRIMARY KEY, embedding BLOB NOT NULL, dimensions INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS code_fts USING fts5(title, content, file_path, content='code_chunks', content_rowid='id');
    CREATE TRIGGER IF NOT EXISTS code_chunks_ai AFTER INSERT ON code_chunks BEGIN
      INSERT INTO code_fts(rowid, title, content, file_path) VALUES (new.id, new.title, new.content, new.file_path);
    END;
    CREATE TRIGGER IF NOT EXISTS code_chunks_ad AFTER DELETE ON code_chunks BEGIN
      INSERT INTO code_fts(code_fts, rowid, title, content, file_path) VALUES ('delete', old.id, old.title, old.content, old.file_path);
      DELETE FROM code_embeddings WHERE chunk_id = old.id;
    END;
  `);
}

function chunkFiles(files, chunker) {
  if (chunker) return chunker(files);
  const out = execFileSync('python3', ['-I', join(HERE, 'chunk.py')], {
    input: JSON.stringify(files), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  });
  return JSON.parse(out);
}

/**
 * Index the allow-listed repos. `deps.listFiles(repo)`, `deps.readFile(abs)` and `deps.chunker(files)`
 * are injectable for tests. Returns counts.
 */
export function indexCode({ repos = codeRepos(), deps = {} } = {}) {
  const db = getDb();
  ensureCodeSchema(db);
  const listFiles = deps.listFiles || ((repo) => execFileSync('git', ['-C', repo.dir, 'ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean));
  const readFile = deps.readFile || ((repoDir, rel) => readRepoFile(repoDir, rel));

  const known = new Map(db.prepare('SELECT path, content_hash FROM code_files').all().map((r) => [r.path, r.content_hash]));
  const seen = new Set();
  const changed = [];
  let skippedFiles = 0;
  for (const repo of repos) {
    let files;
    try { files = listFiles(repo); } catch { continue; } // repo missing: leave its index alone
    for (const rel of files) {
      if (!eligible(rel)) continue;
      const path = `${repo.name}/${rel}`;
      let text;
      try { text = readFile(repo.dir, rel); } catch { continue; }
      if (text == null || text.includes('\u0000')) continue;
      // Whole-file secret check before chunking: a secret split across a chunk boundary can't slip through.
      // A skipped file is not 'seen', so any chunks it had are removed below.
      if (looksSecret(text)) { skippedFiles++; continue; }
      seen.add(path);
      const hash = createHash('sha256').update(text).digest('hex');
      if (known.get(path) === hash) continue;
      changed.push({ path, text, hash });
    }
  }

  const delChunks = db.prepare('DELETE FROM code_chunks WHERE file_path = ?');
  const delFile = db.prepare('DELETE FROM code_files WHERE path = ?');
  const insChunk = db.prepare(`INSERT INTO code_chunks (file_path, symbol, start_line, end_line, title, content)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const upFile = db.prepare(`INSERT INTO code_files (path, content_hash, chunks, indexed_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(path) DO UPDATE SET content_hash = excluded.content_hash, chunks = excluded.chunks, indexed_at = excluded.indexed_at`);

  let removed = 0;
  db.transaction(() => {
    for (const path of known.keys()) {
      if (seen.has(path)) continue;
      delChunks.run(path);
      delFile.run(path);
      removed++;
    }
  })();

  let chunksWritten = 0;
  let skippedSensitive = 0;
  const BATCH = 200;
  for (let i = 0; i < changed.length; i += BATCH) {
    const batch = changed.slice(i, i + BATCH);
    const chunks = chunkFiles(batch.map(({ path, text }) => ({ path, text })), deps.chunker);
    const byPath = new Map();
    for (const c of chunks) (byPath.get(c.path) || byPath.set(c.path, []).get(c.path)).push(c);
    db.transaction(() => {
      for (const f of batch) {
        delChunks.run(f.path);
        let n = 0;
        for (const c of byPath.get(f.path) || []) {
          const content = `File: ${f.path}\nSymbol: ${c.symbol}\nLines: ${c.start}-${c.end}\n\n${c.text}`;
          if (looksSecret(content)) { skippedSensitive++; continue; } // second layer, per chunk
          insChunk.run(f.path, c.symbol, c.start, c.end, `${f.path}:${c.symbol} (L${c.start}-L${c.end})`.slice(0, 300), content);
          n++;
        }
        upFile.run(f.path, f.hash, n);
        chunksWritten += n;
      }
    })();
  }
  return { files_changed: changed.length, files_removed: removed, files_skipped_sensitive: skippedFiles, chunks_written: chunksWritten, chunks_skipped_sensitive: skippedSensitive };
}

// Embed chunks that have no embedding yet (new or re-indexed files).
export async function embedCodeChunks({ limit = 500, embed } = {}) {
  const db = getDb();
  ensureCodeSchema(db);
  const { generateEmbedding, embeddingToBuffer } = await import('../embeddings/embed.js');
  const generate = embed || generateEmbedding;
  const rows = db.prepare(`SELECT c.id, c.content FROM code_chunks c
    LEFT JOIN code_embeddings e ON e.chunk_id = c.id WHERE e.chunk_id IS NULL LIMIT ?`).all(limit);
  const ins = db.prepare('INSERT OR REPLACE INTO code_embeddings (chunk_id, embedding, dimensions) VALUES (?, ?, ?)');
  for (const r of rows) {
    const emb = await generate(r.content.slice(0, 2000));
    ins.run(r.id, embeddingToBuffer(emb), emb.length);
  }
  return { embedded: rows.length, remaining: rows.length === limit };
}

// Re-check the repos on an interval inside the KB server (cheap: only changed files are re-chunked).
export function startCodeIndexLoop({ intervalMs = 30 * 60 * 1000, log = console.error } = {}) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = indexCode();
      let embedded = 0;
      for (;;) { const e = await embedCodeChunks(); embedded += e.embedded; if (!e.remaining) break; }
      if (r.files_changed || r.files_removed || embedded) log(`[KB] code index: ${JSON.stringify({ ...r, embedded })}`);
    } catch (err) {
      log(`[KB] code index: ${err.message}`);
    } finally {
      running = false;
    }
  };
  tick();
  return setInterval(tick, intervalMs).unref();
}
