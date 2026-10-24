// KB retrieval grid (KB 4043): retrieval source × local reranker, on labelled questions.
// Runs against an EVAL COPY of the KB database. Writes one JSONL row per (arm, question).
//
// node eval/retrieval/run-grid.mjs --db <eval.db> --pilot <dir> --out <file.jsonl>
//   [--sources A0,A1,B,C] [--rerankers none,minilm-l6,bge-base,bge-v2-m3,mxbai-base] [--sets R,S,T] [--split dev|heldout|all]
import Database from 'better-sqlite3';
import { readFileSync, appendFileSync, existsSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { setDbForTesting, searchDocuments } from '../../src/db.js';
import { hybridSearch, semanticSearch } from '../../src/embeddings/search.js';
import { rerank } from '../../src/embeddings/rerank.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => {
  if (v.startsWith('--')) a.push([v.slice(2), arr[i + 1]]);
  return a;
}, []));
const pilot = args.pilot || '/mnt/media-vol/kb-retrieval-pilot';
const dbPath = args.db || join(pilot, 'kb_eval.db');
const out = args.out || join(pilot, 'grid.jsonl');
const sources = (args.sources || 'A0,A1,B,C').split(',');
const rerankers = (args.rerankers || 'none,minilm-l6,bge-base,bge-v2-m3,mxbai-base').split(',');
const sets = (args.sets || 'R,S,T').split(',');
const split = args.split || 'dev';
const POOL = 30;
const cacheDir = join(pilot, 'models');

const db = new Database(dbPath);
setDbForTesting(db);
const sensitive = new Set(JSON.parse(readFileSync(join(pilot, 'sensitive_ids.json'), 'utf8')));
const docStmt = db.prepare('SELECT title, content FROM documents WHERE id = ?');

let questions = [];
for (const s of sets) questions.push(...JSON.parse(readFileSync(join(pilot, `set_${s}.json`), 'utf8')));
if (split !== 'all') questions = questions.filter((q) => q.split === split);

// Candidate = { key, kb_id|null, title, text? }. key is "kb:<id>" or "code:<path>".
const kbCand = (id, title) => ({ key: `kb:${id}`, kb_id: id, title });

function xerj(query) {
  const raw = execFileSync('python3', ['-I', join(pilot, 'xerj_search.py'), '--k', String(POOL), query], {
    encoding: 'utf8', timeout: 30000,
  });
  return JSON.parse(raw).map((h) => (h.kb_id != null
    ? kbCand(h.kb_id, h.title)
    : { key: `code:${h.path}`, kb_id: null, title: h.title || h.path, text: h.text }));
}

function rrf(lists, k = 60) {
  const score = new Map();
  const item = new Map();
  for (const list of lists) list.forEach((c, i) => {
    score.set(c.key, (score.get(c.key) || 0) + 1 / (k + i + 1));
    if (!item.has(c.key)) item.set(c.key, c);
  });
  return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, POOL).map(([key]) => item.get(key));
}

async function retrieve(source, query, cache) {
  const t = performance.now();
  let list;
  if (source === 'A0') list = searchDocuments(query, POOL).map((r) => kbCand(r.id, r.title));
  else if (source === 'A1') list = (await hybridSearch(query, { limit: POOL })).map((r) => kbCand(r.id, r.title));
  else if (source === 'A2') {
    // POST-HOC arm (added after dev showed A1's merge underperforming): reciprocal-rank fusion of FTS and semantic.
    const fts = searchDocuments(query, POOL).map((r) => kbCand(r.id, r.title));
    const sem = (await semanticSearch(query, { limit: POOL })).map((r) => kbCand(r.document_id, r.title));
    list = rrf([fts, sem]);
  }
  else if (source === 'B') list = xerj(query);
  else if (source === 'C') {
    const a1 = cache.A1 || (await retrieve('A1', query, cache)).list;
    const b = cache.B || (await retrieve('B', query, cache)).list;
    list = rrf([a1, b]);
  } else throw new Error(`unknown source ${source}`);
  const ms = performance.now() - t;
  cache[source] = list;
  return { list, ms };
}

function passageOf(c) {
  if (c.kb_id == null) return `${c.title}\n${c.text || ''}`;
  if (sensitive.has(c.kb_id)) return null; // sensitive bodies never reach a model
  const d = docStmt.get(c.kb_id);
  return d ? `${d.title}\n${(d.content || '').slice(0, 2000)}` : c.title;
}

function tokensOf(c) {
  if (c.kb_id == null) return Math.ceil((c.text || '').length / 4);
  const d = docStmt.get(c.kb_id);
  return d ? Math.ceil((d.content || '').length / 4) : 0;
}

const needXerj = sources.some((s) => s === 'B' || s === 'C');
if (needXerj && !existsSync(join(pilot, 'xerj_search.py'))) throw new Error('xerj_search.py missing; drop B,C from --sources');

// Rows are appended as they finish so a killed run keeps its work; already-done (arm, qid) pairs are skipped.
const done = new Set(existsSync(out)
  ? readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => { const r = JSON.parse(l); return `${r.arm}|${r.qid}`; })
  : []);
const batchSize = Number(args.batch || 4);
let written = 0;
let n = 0;
for (const q of questions) {
  const cache = {};
  const gold = new Set(q.gold);
  for (const source of sources) {
    const { list, ms } = await retrieve(source, q.query, cache);
    for (const rr of rerankers) {
      if (done.has(`${source}+${rr}|${q.qid}`)) continue;
      let ranked = list;
      let rerankMs = 0;
      if (rr !== 'none') {
        const t = performance.now();
        ranked = await rerank(rr, q.query, list, passageOf, { cacheDir, batchSize });
        rerankMs = performance.now() - t;
      }
      const top = ranked.slice(0, 10);
      const keys = top.map((c) => c.key);
      const firstGold = top.findIndex((c) => gold.has(c.kb_id));
      let tokens = 0;
      for (let i = 0; i < (firstGold >= 0 ? firstGold + 1 : top.length); i++) tokens += tokensOf(top[i]);
      const row = {
        arm: `${source}+${rr}`, source, reranker: rr, qid: q.qid, set: q.set, split: q.split,
        hit5: firstGold >= 0 && firstGold < 5, hit10: firstGold >= 0, rank: firstGold >= 0 ? firstGold + 1 : null,
        tokens_to_evidence: tokens, retrieve_ms: ms, rerank_ms: rerankMs, pool: list.length, top10: keys,
      };
      if (q.superseded != null) {
        const cur = keys.indexOf(`kb:${q.gold[0]}`);
        const old = keys.indexOf(`kb:${q.superseded}`);
        row.stale_ok = cur >= 0 && (old < 0 || cur < old);
      }
      appendFileSync(out, JSON.stringify(row) + '\n');
      written++;
    }
  }
  if (++n % 10 === 0) console.error(`${n}/${questions.length}`);
}
console.error(`wrote ${written} new rows to ${out}`);
