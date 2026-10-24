// Code index: git-tracked source files from allow-listed repos, split into chunks, kept in their OWN tables
// (code_chunks, code_fts, code_embeddings). Code never enters `documents`, so note search, its FTS statistics,
// kb_list, exports and the vault sync are untouched. Re-indexes a file only when its content changes; removes
// chunks of deleted files; never stores a chunk that looks like it holds a secret.
import { execFileSync } from 'child_process';
import { readFileSync, statSync } from 'fs';
import { createHash } from 'crypto';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import { getDb } from '../db.js';
import { isSensitive } from '../sensitivity.js';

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

const CODE_EXT = /\.(py|js|mjs|cjs|ts|tsx|jsx|sh|bash|sql|ya?ml|toml)$|(^|\/)Dockerfile$/;
const SKIP = /(^|\/)(\.env[^/]*|[^/]*secret[^/]*|[^/]*\.(key|pem|db|sqlite3?)|credentials[^/]*)$|(^|\/)(config|data|node_modules|\.git|\.superpowers|\.claude)\//i;
const MAX_BYTES = 1024 * 1024;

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
  const readFile = deps.readFile || ((abs) => (statSync(abs).size > MAX_BYTES ? null : readFileSync(abs, 'utf8')));

  const known = new Map(db.prepare('SELECT path, content_hash FROM code_files').all().map((r) => [r.path, r.content_hash]));
  const seen = new Set();
  const changed = [];
  for (const repo of repos) {
    let files;
    try { files = listFiles(repo); } catch { continue; } // repo missing: leave its index alone
    for (const rel of files) {
      if (!eligible(rel)) continue;
      const path = `${repo.name}/${rel}`;
      let text;
      try { text = readFile(join(repo.dir, rel)); } catch { continue; }
      if (text == null || text.includes('\u0000')) continue;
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
          if (isSensitive({ title: f.path, content })) { skippedSensitive++; continue; }
          insChunk.run(f.path, c.symbol, c.start, c.end, `${f.path}:${c.symbol} (L${c.start}-L${c.end})`.slice(0, 300), content);
          n++;
        }
        upFile.run(f.path, f.hash, n);
        chunksWritten += n;
      }
    })();
  }
  return { files_changed: changed.length, files_removed: removed, chunks_written: chunksWritten, chunks_skipped_sensitive: skippedSensitive };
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
