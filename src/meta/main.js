// cdc-cfjx (b): entry for the CutDaCord meta KB instance. OFF unless KB_META_ENABLED=1, KB_DIR (its own data dir) and
// KB_META_KEY are set. Listens on loopback only by default; never starts the stock KB server or its MCP tools.
import { metaEnabled, createMetaApp } from './app.js';

export async function startMeta(env = process.env) {
  if (!metaEnabled(env)) {
    throw new Error('meta KB is off: set KB_META_ENABLED=1, KB_DIR (a dedicated data dir) and KB_META_KEY (24+ chars)');
  }
  const { getDb } = await import('../db.js');           // after the flag check: nothing opens a DB when off
  const { createSegmentStore } = await import('../segment.js');
  const db = getDb();
  // Removed means gone from the files too: overwrite freed pages and the word index's old entries, and (below) empty
  // the write-ahead log after every delete.
  db.pragma('secure_delete = ON');
  db.exec("INSERT INTO documents_fts(documents_fts, rank) VALUES('secure-delete', 1)");
  const store = createSegmentStore(db, env.KB_META_EMBED === '1' ? {} : { embed: null }); // refuses operator rows; words only
  const app = createMetaApp({ store, key: env.KB_META_KEY, scrub: () => db.pragma('wal_checkpoint(TRUNCATE)') });
  const port = parseInt(env.KB_META_PORT || '3939', 10);
  const host = env.KB_META_HOST || '127.0.0.1';
  return new Promise((resolve) => { const s = app.listen(port, host, () => resolve(s)); });
}
