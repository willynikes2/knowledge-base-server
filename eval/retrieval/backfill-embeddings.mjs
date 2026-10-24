// Backfill MiniLM embeddings into an EVAL COPY of the KB database (never the live DB).
// Mirrors the vault indexer: one chunk per document, first 2000 chars embedded, 500-char preview.
// Usage: node eval/retrieval/backfill-embeddings.mjs /path/to/kb_eval.db
import Database from 'better-sqlite3';
import { DB_PATH } from '../../src/paths.js';
import { generateEmbedding, embeddingToBuffer } from '../../src/embeddings/embed.js';

const target = process.argv[2];
if (!target) throw new Error('usage: backfill-embeddings.mjs <eval-db-path>');
if (target === DB_PATH) throw new Error('refusing to write the live KB database');

const db = new Database(target);
const docs = db.prepare(`
  SELECT d.id, d.content, vf.vault_path FROM documents d
  LEFT JOIN vault_files vf ON vf.document_id = d.id
  WHERE d.id NOT IN (SELECT document_id FROM embeddings)
`).all();
const insert = db.prepare(`
  INSERT INTO embeddings (document_id, vault_path, chunk_index, chunk_text, embedding, dimensions)
  VALUES (?, ?, 0, ?, ?, ?)
`);
const t0 = Date.now();
let n = 0;
for (const d of docs) {
  const body = d.content || '';
  const emb = await generateEmbedding(body.slice(0, 2000));
  insert.run(d.id, d.vault_path, body.slice(0, 500), embeddingToBuffer(emb), emb.length);
  if (++n % 500 === 0) console.log(`${n}/${docs.length} ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
console.log(`embedded ${n} docs in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
db.close();
