// cdc-cfjx (a): per-segment access to the documents table. The CutDaCord meta KB is one instance of this server;
// every row carries `segment` (the member's account id; '' = operator). This module is the ONLY door for members:
// the segment is bound when the store is made (from the server-side session), never read from a request body, and
// every statement below carries `d.segment = ?`. Nothing here touches the single-tenant functions in db.js.
import { embeddingToBuffer, bufferToEmbedding, cosineSimilarity, generateEmbedding } from './embeddings/embed.js';

const SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED = new Set(['operator', 'admin', 'system']);

export function assertSegment(segment) {
  if (typeof segment !== 'string' || !SEGMENT_RE.test(segment) || RESERVED.has(segment.toLowerCase())) {
    throw new Error('segment required: a 1-64 char id (letters, digits, _ -) that is not reserved');
  }
  return segment;
}

const STOP = new Set(['a', 'an', 'the', 'is', 'are', 'was', 'of', 'in', 'for', 'on', 'with', 'to', 'and', 'or', 'not', 'my', 'i', 'it']);

// Only plain words reach FTS5: no operators, columns, quotes or wildcards of the caller's choosing.
function ftsTerms(query) {
  return String(query || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(t => t.length > 1 && !STOP.has(t))
    .slice(0, 12);
}

// A member store belongs on the CutDaCord meta KB instance only. If the DB already holds operator rows (segment ''),
// member rows would sit next to them and the single-tenant paths (search, trust, supersession, export) would mix them,
// so this factory REFUSES. There is deliberately no option to turn that off: the only parameter that changes behaviour
// is the embedder (tests pass a fake one). The guard runs once, at startup.
export function createSegmentStore(db, { embed = generateEmbedding } = {}) {
  if (db.prepare("SELECT 1 FROM documents WHERE segment = '' LIMIT 1").get()) {
    throw new Error("refusing to open member segments on a DB that holds operator rows (segment ''): use the separate meta KB instance (KB_DIR)");
  }
  const forSegment = (segmentArg) => {
    const segment = assertSegment(segmentArg);

    const ownRow = (id) => db.prepare('SELECT id FROM documents WHERE id = ? AND segment = ?').get(id, segment);

    return {
      segment,

      // The body cannot choose the segment: any `segment` field on `doc` is ignored.
      async insert({ title, content, source, doc_type, tags, file_size }) {
        const r = db.prepare(`INSERT INTO documents (title, content, source, doc_type, tags, file_size, segment)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(title, content, source || null, doc_type, tags || '', file_size || 0, segment);
        const id = Number(r.lastInsertRowid);
        if (embed) {
          try { await this.addEmbedding(id, `${title}\n${content}`.slice(0, 2000), await embed(`${title}\n${content}`)); }
          catch { /* best effort: FTS still finds it */ }
        }
        return { id, title, doc_type, segment };
      },

      async addEmbedding(documentId, chunkText, vector) {
        if (!ownRow(documentId)) throw new Error(`document ${documentId} is not in segment`);
        db.prepare(`INSERT INTO embeddings (document_id, chunk_index, chunk_text, embedding, dimensions)
          VALUES (?, 0, ?, ?, ?)
          ON CONFLICT(document_id, chunk_index) DO UPDATE SET chunk_text = excluded.chunk_text,
            embedding = excluded.embedding, dimensions = excluded.dimensions`)
          .run(documentId, chunkText, embeddingToBuffer(vector), vector.length);
      },

      search(query, limit = 20) {
        const terms = ftsTerms(query);
        if (!terms.length) return [];
        const stmt = db.prepare(`
          SELECT d.id, d.title, snippet(documents_fts, 1, '<mark>', '</mark>', '...', 30) AS snippet,
                 d.doc_type, d.tags, d.created_at, bm25(documents_fts, 10.0, 1.0, 5.0) AS rank
          FROM documents_fts f JOIN documents d ON d.id = f.rowid
          WHERE documents_fts MATCH ? AND d.segment = ?
          ORDER BY rank LIMIT ?`);
        const q = (join) => terms.map(t => `"${t}" *`).join(join);
        let rows = stmt.all(q(' AND '), segment, limit);
        if (!rows.length && terms.length > 1) rows = stmt.all(q(' OR '), segment, limit);
        return rows;
      },

      async semanticSearch(query, { limit = 10, type } = {}) {
        if (!embed) return [];
        const qv = await embed(query);
        let sql = `SELECT e.document_id, e.chunk_text, e.embedding, d.title, d.doc_type, d.tags
          FROM embeddings e JOIN documents d ON d.id = e.document_id WHERE d.segment = ?`;
        const params = [segment];
        if (type) { sql += ' AND d.doc_type = ?'; params.push(type); }
        return db.prepare(sql).all(...params)
          .map(r => ({ document_id: r.document_id, title: r.title, type: r.doc_type, tags: r.tags,
            chunk_preview: r.chunk_text?.slice(0, 200), score: cosineSimilarity(qv, bufferToEmbedding(r.embedding)) }))
          .filter(r => r.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);
      },

      list({ type, limit = 50, offset = 0 } = {}) {
        let sql = 'SELECT id, title, doc_type, tags, source, created_at FROM documents WHERE segment = ?';
        const params = [segment];
        if (type) { sql += ' AND doc_type = ?'; params.push(type); }
        sql += ' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?';
        return db.prepare(sql).all(...params, limit, offset);
      },

      get(id) {
        return db.prepare('SELECT * FROM documents WHERE id = ? AND segment = ?').get(id, segment) || null;
      },

      // Dedupe key for retried writers: the stored `source` is "<source>#<ref>"; looked up inside this segment only.
      findBySource(source) {
        return db.prepare('SELECT id FROM documents WHERE segment = ? AND source = ?').get(segment, source) || null;
      },

      // The member's right to take their data: everything in this segment, nothing else.
      exportAll() {
        return db.prepare('SELECT id, title, content, doc_type, tags, source, created_at FROM documents WHERE segment = ? ORDER BY id').all(segment);
      },

      // ...and to erase it (rows and their embeddings; the FK cascade removes the embeddings).
      deleteAll() {
        return db.prepare('DELETE FROM documents WHERE segment = ?').run(segment).changes;
      },

      delete(id) {
        return db.prepare('DELETE FROM documents WHERE id = ? AND segment = ?').run(id, segment).changes > 0;
      },
    };
  };
  return { forSegment };
}
