// Step 15.2 (tasks/todo.md): the held-out source pool for the KB x harness reliability study (KB 4377).
// Internal, non-sensitive notes of real length, excluding every gold note used in any earlier eval
// (sets R, S, T, K and the 25 downstream questions), so the confirmatory questions are genuinely new.
import Database from 'better-sqlite3';
import { readFileSync, writeFileSync } from 'fs';
import { trustOf } from '../../src/trust.js';
import { isSensitive } from '../../src/sensitivity.js';

const PRIOR = '/mnt/media-vol/kb-retrieval-pilot/';
const OUT = '/mnt/media-vol/kb-reliability/';

const used = new Set();
for (const s of ['R', 'S', 'T', 'K']) {
  for (const q of JSON.parse(readFileSync(`${PRIOR}set_${s}.json`, 'utf8'))) {
    (q.gold || []).forEach(g => used.add(Number(g)));
    if (q.superseded) used.add(Number(q.superseded));
  }
}
for (const q of JSON.parse(readFileSync(`${PRIOR}downstream_questions.json`, 'utf8'))) (q.gold || []).forEach(g => used.add(Number(g)));

const db = new Database(`${OUT}kb_study.db`, { readonly: true });
const rows = db.prepare('SELECT id, title, content, tags, source, doc_type, created_at FROM documents').all();
const pool = [];
const why = {};
for (const d of rows) {
  const reason = used.has(d.id) ? 'used_in_prior_eval'
    : trustOf(d) !== 'internal' ? 'external'
      : isSensitive(d) ? 'sensitive'
        : (d.content || '').length < 500 ? 'too_short' : null;
  if (reason) { why[reason] = (why[reason] || 0) + 1; continue; }
  pool.push({ id: d.id, doc_type: d.doc_type, len: d.content.length, title: d.title, created_at: d.created_at });
}
writeFileSync(`${OUT}source_pool.json`, JSON.stringify({ excluded_ids: [...used].sort((a, b) => a - b), pool }, null, 1));
const byType = {};
for (const p of pool) byType[p.doc_type] = (byType[p.doc_type] || 0) + 1;
console.log('docs', rows.length, 'prior-eval gold excluded', used.size, 'reasons', JSON.stringify(why));
console.log('pool', pool.length, JSON.stringify(byType));
