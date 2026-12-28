// "Supersedes #N" links between notes (tasks/todo.md step 14): the newest record wins.
// Only INTERNAL notes can supersede (an external page claiming to replace an owner decision is ignored).
import { getDb } from './db.js';
import { trustOf } from './trust.js';

const DECL = /supersed\w*\W{0,3}(?:[^.\n#]{0,60}?)(?:KB\s*#?\s?|#\s?)(\d{2,5})/gi;
const HEAD = 1500;
const TTL_MS = 5 * 60 * 1000;

/** Build { olderId -> newestSuccessorId } from documents. `rows` is injectable for tests. */
export function buildLinks(rows, exists = new Set(rows.map(r => r.id))) {
  const direct = new Map(); // newer -> Set(older)
  for (const r of rows) {
    if (r.doc_type === 'synthesis' || trustOf(r) !== 'internal') continue;
    const head = `${r.title || ''}\n${(r.content || '').slice(0, HEAD)}`;
    for (const m of head.matchAll(DECL)) {
      const older = Number(m[1]);
      if (older === r.id || !exists.has(older)) continue;
      if (!direct.has(r.id)) direct.set(r.id, new Set());
      direct.get(r.id).add(older);
    }
  }
  // successor of each older note = the newest note that (transitively) supersedes it
  const supersededBy = new Map();
  const newerOf = new Map(); // older -> direct newer ids
  for (const [newer, olds] of direct) for (const o of olds) {
    if (!newerOf.has(o)) newerOf.set(o, []);
    newerOf.get(o).push(newer);
  }
  const newest = (id, seen = new Set()) => {
    const ups = (newerOf.get(id) || []).filter(n => !seen.has(n));
    if (!ups.length) return id;
    seen.add(id);
    return ups.map(n => newest(n, seen)).sort((a, b) => b - a)[0]; // highest id = most recent record
  };
  for (const older of newerOf.keys()) supersededBy.set(older, newest(older));
  return supersededBy;
}

let cache = { at: 0, links: new Map() };
export function getLinks(now = Date.now()) {
  if (now - cache.at < TTL_MS) return cache.links;
  const rows = getDb().prepare(`SELECT id, title, content, source, doc_type FROM documents
    WHERE title LIKE '%upersed%' OR content LIKE '%upersed%'`).all();
  const exists = new Set(getDb().prepare('SELECT id FROM documents').all().map(r => r.id));
  cache = { at: now, links: buildLinks(rows, exists) };
  return cache.links;
}
export function resetLinksCache() { cache = { at: 0, links: new Map() }; }

/**
 * Put each superseded note right after its newest successor; pull the successor in when only the old note
 * is present. `fetchDoc(id)` returns a minimal result row for a pulled-in successor.
 */
export function applySupersession(results, links, fetchDoc) {
  if (!links.size) return results;
  const byId = new Map(results.map(r => [r.id, r]));
  const out = [];
  const placed = new Set();
  for (const r of results) {
    if (placed.has(r.id)) continue;
    const succ = links.get(r.id);
    if (succ && succ !== r.id) {
      // old note: emit successor first (from the pool, or pulled in), then the old one
      if (!placed.has(succ)) {
        const s = byId.get(succ) || fetchDoc(succ);
        if (s) { out.push({ ...s, supersedes_shown: r.id }); placed.add(succ); }
      }
      out.push({ ...r, superseded_by: succ });
      placed.add(r.id);
    } else {
      out.push(r);
      placed.add(r.id);
    }
  }
  return out;
}
