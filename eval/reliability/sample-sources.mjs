// Step 15.3 (tasks/todo.md): seeded candidate sources per stratum for the question authors.
// Authors write questions only from these lists (3x what each stratum needs), so nobody picks easy notes.
import Database from 'better-sqlite3';
import { readFileSync, writeFileSync } from 'fs';

const OUT = '/mnt/media-vol/kb-reliability/';
const SEED = 20261025;

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}
function shuffle(list, seed) {
  const a = [...list];
  const r = rng(seed);
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

const { pool } = JSON.parse(readFileSync(`${OUT}source_pool.json`, 'utf8'));
const ids = new Set(pool.map(p => p.id));
const db = new Database(`${OUT}kb_study.db`, { readonly: true });
const doc = (id) => db.prepare('SELECT id, title, doc_type, tags, length(content) AS len FROM documents WHERE id = ?').get(id);

const FACT_TYPES = new Set(['session', 'fix', 'decision', 'lesson', 'research', 'mistake', 'note', 'text', 'markdown']);
const fact = shuffle(pool.filter(p => FACT_TYPES.has(p.doc_type) && p.len >= 800), SEED + 1).slice(0, 270).map(p => p.id);
const workflow = shuffle(pool.filter(p => ['workflow', 'fix', 'pattern'].includes(p.doc_type) && p.len >= 800 && !fact.includes(p.id)), SEED + 2).slice(0, 120).map(p => p.id);

// Multi-hop: a pool note that cites another pool note by KB id ("KB #1234", "KB 1234", "#1234").
const cite = /\bKB\s*#?\s?(\d{3,5})\b/g;
const pairs = [];
for (const p of shuffle(pool, SEED + 3)) {
  const text = db.prepare('SELECT content FROM documents WHERE id = ?').get(p.id).content;
  for (const m of text.matchAll(cite)) {
    const other = Number(m[1]);
    if (other !== p.id && ids.has(other)) { pairs.push([p.id, other]); break; }
  }
  if (pairs.length >= 120) break;
}

const corrections = db.prepare(`SELECT id FROM documents WHERE title LIKE 'CORRECTION%' OR title LIKE '%supersede%' OR content LIKE '%supersedes%' OR content LIKE '%corrects KB%'`).all()
  .map(r => r.id).filter(id => ids.has(id));

const code = shuffle(db.prepare(`SELECT id, file_path, symbol, start_line, end_line FROM code_chunks
  WHERE symbol IS NOT NULL AND symbol != '' AND end_line - start_line >= 8`).all(), SEED + 4).slice(0, 150);

const out = {
  seed: SEED,
  snapshot: 'kb_study.db',
  need: { fact: 90, workflow: 40, multihop: 40, supersession: 20, code: 50, unanswerable: 60 },
  fact: fact.map(doc),
  workflow: workflow.map(doc),
  multihop: pairs.map(([a, b]) => ({ a: doc(a), b: doc(b) })),
  supersession: shuffle(corrections, SEED + 5).map(doc),
  code,
};
writeFileSync(`${OUT}candidates.json`, JSON.stringify(out, null, 1));
console.log(Object.fromEntries(Object.entries(out).filter(([k]) => Array.isArray(out[k])).map(([k, v]) => [k, v.length])));
