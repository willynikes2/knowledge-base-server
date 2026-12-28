// Keep one embedding per document current: embed documents that have none, or were updated after theirs.
// Runs inside the long-running KB server only (see setLocalSearch in search.js).
import { getDb } from '../db.js';

export async function embedMissing({ limit = 200, embed } = {}) {
  const db = getDb();
  const generate = embed || (await import('./embed.js')).generateEmbedding;
  const { embeddingToBuffer } = await import('./embed.js');
  const rows = db.prepare(`
    SELECT d.id, d.content, vf.vault_path
    FROM documents d
    LEFT JOIN vault_files vf ON vf.document_id = d.id
    LEFT JOIN embeddings e ON e.document_id = d.id AND e.chunk_index = 0
    WHERE e.id IS NULL OR d.updated_at > e.created_at
    LIMIT ?
  `).all(limit);
  const upsert = db.prepare(`
    INSERT INTO embeddings (document_id, vault_path, chunk_index, chunk_text, embedding, dimensions, created_at)
    VALUES (?, ?, 0, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(document_id, chunk_index) DO UPDATE SET
      vault_path = excluded.vault_path, chunk_text = excluded.chunk_text,
      embedding = excluded.embedding, dimensions = excluded.dimensions, created_at = excluded.created_at
  `);
  let done = 0;
  for (const r of rows) {
    const body = r.content || '';
    const emb = await generate(body.slice(0, 2000));
    upsert.run(r.id, r.vault_path || null, body.slice(0, 500), embeddingToBuffer(emb), emb.length);
    done++;
  }
  return { embedded: done, remaining: rows.length === limit };
}

// Drain the backlog, then re-check on an interval. Never throws into the server.
export function startEmbeddingLoop({ intervalMs = 5 * 60 * 1000, log = console.error } = {}) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      let total = 0;
      for (;;) {
        const { embedded, remaining } = await embedMissing();
        total += embedded;
        if (!remaining) break;
      }
      if (total) log(`[KB] embedded ${total} document(s)`);
    } catch (err) {
      log(`[KB] embedding loop: ${err.message}`);
    } finally {
      running = false;
    }
  };
  tick();
  return setInterval(tick, intervalMs).unref();
}
