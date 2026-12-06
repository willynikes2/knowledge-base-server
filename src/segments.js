// cdc-cfjx (a): the CutDaCord meta KB. ONE database (the same documents + FTS5 + embeddings tables our own KB uses), with one
// invisible SEGMENT per member. This module is the only way a member's data is read or written:
//   const kb = new SegmentKb(db).forSegment(segmentFromTheServerSession);
// The handle is bound to its segment when it is made, so no argument a request or a model can send names another segment, and
// every statement below filters on that segment (operator rows have the empty segment and are never reachable). Do not run the
// operator MCP/search code against a member instance: it knows nothing about segments.
// Facts are append-only with provenance (kind, ref, actor, at). Anonymize (the retention choice) drops identifiers, free-text notes
// and the segment link and keeps title-level learning; erase and export are per segment.

export const ANONYMIZED = 'anonymized';
const RESERVED = new Set(['operator', ANONYMIZED]);
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;
const KIND_RE = /^[a-z][a-z_]{0,23}$/;
const ACTORS = new Set(['member', 'ai', 'system']);
const TITLE_MAX = 200;
const CONTENT_MAX = 20000;
const REF_MAX = 120;
const TERMS_MAX = 8;

export function checkSegment(segment) {
  if (typeof segment !== 'string' || !SEGMENT_RE.test(segment) || RESERVED.has(segment.toLowerCase())) {
    throw new Error('segment must be a server-issued id (8-64 letters, digits, - or _), never empty or reserved');
  }
  return segment;
}

function clean(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function terms(query) {
  const seen = [];
  for (const t of String(query ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (t.length > 1 && !seen.includes(t)) seen.push(t);
  }
  return seen.slice(0, TERMS_MAX);
}

export class SegmentKb {
  constructor(db) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS segment_facts (
        document_id INTEGER PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
        segment TEXT NOT NULL,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL,
        actor TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_segment_facts_key ON segment_facts(segment, kind, ref, at);
      CREATE INDEX IF NOT EXISTS idx_segment_facts_segment ON segment_facts(segment);
    `);
  }

  forSegment(segment) {
    return new SegmentHandle(this.db, checkSegment(segment));
  }
}

class SegmentHandle {
  #db;
  #segment;

  constructor(db, segment) {
    this.#db = db;
    this.#segment = segment;
  }

  ingest({ kind, ref, actor, title, content, at } = {}) {
    if (!KIND_RE.test(String(kind ?? ''))) throw new Error('kind must be a short lowercase word');
    const cleanRef = clean(ref);
    if (!cleanRef || cleanRef.length > REF_MAX) throw new Error('ref is required (the id of the source row)');
    if (!ACTORS.has(actor)) throw new Error('actor must be member, ai or system');
    const cleanTitle = clean(title);
    if (!cleanTitle || cleanTitle.length > TITLE_MAX) throw new Error('title is required (200 characters at most)');
    const body = clean(content ?? cleanTitle);
    if (body.length > CONTENT_MAX) throw new Error('content is too long');
    const when = clean(at) || new Date().toISOString();
    const db = this.#db;
    return db.transaction(() => {
      const known = db.prepare('SELECT document_id FROM segment_facts WHERE segment = ? AND kind = ? AND ref = ? AND at = ?')
        .get(this.#segment, kind, cleanRef, when);
      if (known) return this.get(known.document_id);
      const info = db.prepare(`INSERT INTO documents (title, content, source, doc_type, tags, segment) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(cleanTitle, body || cleanTitle, `${kind}:${cleanRef}`, kind, `${kind},${actor}`, this.#segment);
      db.prepare('INSERT INTO segment_facts (document_id, segment, kind, ref, actor, at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(info.lastInsertRowid, this.#segment, kind, cleanRef, actor, when);
      return this.get(Number(info.lastInsertRowid));
    })();
  }

  get(id) {
    return this.#db.prepare(`SELECT d.id, d.title, d.content, f.kind, f.ref, f.actor, f.at
      FROM documents d JOIN segment_facts f ON f.document_id = d.id WHERE d.id = ? AND d.segment = ? AND f.segment = ?`)
      .get(id, this.#segment, this.#segment) ?? null;
  }

  list({ limit = 50, offset = 0 } = {}) {
    return this.#db.prepare(`SELECT d.id, d.title, f.kind, f.ref, f.actor, f.at
      FROM documents d JOIN segment_facts f ON f.document_id = d.id WHERE d.segment = ? AND f.segment = ?
      ORDER BY f.at DESC, d.id DESC LIMIT ? OFFSET ?`)
      .all(this.#segment, this.#segment, Math.min(Math.max(Number(limit) || 50, 1), 200), Math.max(Number(offset) || 0, 0));
  }

  // The query is data: only letters and digits survive, each word is quoted, so no FTS operator or column filter can be sent.
  search(query, limit = 20) {
    const words = terms(query);
    if (words.length === 0) return [];
    const stmt = this.#db.prepare(`SELECT d.id, d.title, f.kind, f.ref, f.actor, f.at, bm25(documents_fts, 10.0, 1.0, 5.0) AS rank
      FROM documents_fts JOIN documents d ON d.id = documents_fts.rowid JOIN segment_facts f ON f.document_id = d.id
      WHERE documents_fts MATCH ? AND d.segment = ? AND f.segment = ?
      ORDER BY rank LIMIT ?`);
    const cap = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const quoted = words.map(w => `"${w}" *`);
    let rows = stmt.all(quoted.join(' AND '), this.#segment, this.#segment, cap);
    if (rows.length === 0 && words.length > 1) rows = stmt.all(quoted.join(' OR '), this.#segment, this.#segment, cap);
    return rows;
  }

  remove(id) {
    return this.#db.prepare('DELETE FROM documents WHERE id = ? AND segment = ?').run(id, this.#segment).changes;
  }

  exportAll() {
    return this.#db.prepare(`SELECT d.id, d.title, d.content, f.kind, f.ref, f.actor, f.at
      FROM documents d JOIN segment_facts f ON f.document_id = d.id WHERE d.segment = ? AND f.segment = ? ORDER BY f.at, d.id`)
      .all(this.#segment, this.#segment);
  }

  // Member-requested (or account-closed) delete: the facts, their search entries and their embeddings (all cascade from documents).
  erase() {
    return this.#db.prepare('DELETE FROM documents WHERE segment = ?').run(this.#segment).changes;
  }

  // Retention = anonymize: free-text notes go; every other fact keeps its title and kind but loses the member id, the source ref,
  // the actor, the content, the exact time (month only) and its embeddings, and moves to the reserved segment no member maps to.
  anonymize() {
    const db = this.#db;
    return db.transaction(() => {
      const dropped = db.prepare(`DELETE FROM documents WHERE segment = ? AND id IN (SELECT document_id FROM segment_facts WHERE segment = ? AND kind = 'note')`)
        .run(this.#segment, this.#segment).changes;
      const ids = db.prepare('SELECT id FROM documents WHERE segment = ?').all(this.#segment).map(r => r.id);
      const dropEmbedding = db.prepare('DELETE FROM embeddings WHERE document_id = ?');
      const factRow = db.prepare('UPDATE segment_facts SET segment = ?, ref = ?, actor = ?, at = substr(at, 1, 7) WHERE document_id = ?');
      const docRow = db.prepare(`UPDATE documents SET segment = ?, content = title, source = doc_type, tags = doc_type, file_path = NULL WHERE id = ?`);
      for (const id of ids) {
        dropEmbedding.run(id);
        factRow.run(ANONYMIZED, `anon-${id}`, 'system', id);
        docRow.run(ANONYMIZED, id);
      }
      return { kept: ids.length, dropped };
    })();
  }
}
