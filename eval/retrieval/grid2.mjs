// KB retrieval grid v2: score each unique (question, candidate) pair ONCE per reranker, then build every
// source × reranker arm from cached scores. Same results as run-grid.mjs at a fraction of the CPU.
//
//   node grid2.mjs candidates --split dev            # all sources' top-30 pools + retrieval time
//   node grid2.mjs score --reranker bge-base --split dev
//   node grid2.mjs latency --reranker bge-base       # wall time to rerank a real 30-doc pool, 20 queries
//   node grid2.mjs assemble --split dev --out grid.jsonl
// Files live in --pilot (default /mnt/media-vol/kb-retrieval-pilot). Runs against the EVAL COPY of the DB.
import Database from 'better-sqlite3';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { setDbForTesting, searchDocuments } from '../../src/db.js';
import { hybridSearch, semanticSearch } from '../../src/embeddings/search.js';
import { scorePairs, rerank } from '../../src/embeddings/rerank.js';

const [cmd, ...rest] = process.argv.slice(2);
const args = Object.fromEntries(rest.reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]]] : a), []));
const pilot = args.pilot || '/mnt/media-vol/kb-retrieval-pilot';
const split = args.split || 'dev';
const SOURCES = ['A0', 'A1', 'A2', 'B', 'C'];
const RERANKERS = ['none', 'minilm-l6', 'bge-base', 'bge-v2-m3', 'mxbai-base'];
const POOL = 30;
const cacheDir = join(pilot, 'models');
const P = (f) => join(pilot, f);
const readJson = (f) => JSON.parse(readFileSync(P(f), 'utf8'));

const db = new Database(args.db || P('kb_eval.db'));
setDbForTesting(db);
const sensitive = new Set(readJson('sensitive_ids.json'));
const docStmt = db.prepare('SELECT title, content FROM documents WHERE id = ?');

function questions() {
  const qs = [];
  for (const s of ['R', 'S', 'T', 'K']) if (existsSync(P(`set_${s}.json`))) qs.push(...readJson(`set_${s}.json`));
  return split === 'all' ? qs : qs.filter((q) => q.split === split);
}

const kbCand = (id, title) => ({ key: `kb:${id}`, kb_id: id, title });

function rrf(lists, k = 60) {
  const score = new Map();
  const item = new Map();
  for (const list of lists) list.forEach((c, i) => {
    score.set(c.key, (score.get(c.key) || 0) + 1 / (k + i + 1));
    if (!item.has(c.key)) item.set(c.key, c);
  });
  return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, POOL).map(([key]) => item.get(key));
}

function xerj(query) {
  const raw = execFileSync('python3', ['-I', P('xerj_search.py'), '--k', String(POOL), query], { encoding: 'utf8', timeout: 30000 });
  return JSON.parse(raw).map((h) => (h.kb_id != null
    ? kbCand(h.kb_id, h.title)
    : { key: `code:${h.path}`, kb_id: null, title: h.title || h.path, text: (h.text || '').slice(0, 2000) }));
}

async function timed(fn) {
  const t = performance.now();
  const list = await fn();
  return { list, ms: performance.now() - t };
}

function passageOf(c) {
  if (c.kb_id == null) return `${c.title}\n${c.text || ''}`;
  if (sensitive.has(c.kb_id)) return null; // sensitive bodies never reach a model
  const d = docStmt.get(c.kb_id);
  return d ? `${d.title}\n${(d.content || '').slice(0, 2000)}` : c.title;
}

if (cmd === 'candidates') {
  const out = {};
  const qs = questions();
  const prev = existsSync(P(`cand_${split}.json`)) ? readJson(`cand_${split}.json`) : {};
  Object.assign(out, prev);
  for (const [i, q] of qs.entries()) {
    if (out[q.qid]) continue; // already pooled (keeps earlier pools byte-identical)
    const A0 = await timed(() => searchDocuments(q.query, POOL).map((r) => kbCand(r.id, r.title)));
    const A1 = await timed(async () => (await hybridSearch(q.query, { limit: POOL })).map((r) => kbCand(r.id, r.title)));
    // A2 is POST-HOC (added after dev showed A1's merge underperforming): RRF of FTS and semantic.
    const A2 = await timed(async () => rrf([
      searchDocuments(q.query, POOL).map((r) => kbCand(r.id, r.title)),
      (await semanticSearch(q.query, { limit: POOL })).map((r) => kbCand(r.document_id, r.title)),
    ]));
    const B = await timed(() => xerj(q.query));
    const C = { list: rrf([A1.list, B.list]), ms: Math.max(A1.ms, B.ms) }; // the two legs run concurrently
    out[q.qid] = { A0, A1, A2, B, C };
    if ((i + 1) % 20 === 0) console.error(`candidates ${i + 1}/${qs.length}`);
  }
  writeFileSync(P(`cand_${split}.json`), JSON.stringify(out));
  console.error(`wrote cand_${split}.json for ${qs.length} questions`);
} else if (cmd === 'score') {
  const name = args.reranker;
  const file = P(`scores_${name}_${split}.json`);
  const scores = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const cand = readJson(`cand_${split}.json`);
  const qs = questions();
  let n = 0;
  for (const q of qs) {
    if (scores[q.qid]) continue;
    const uniq = new Map();
    for (const s of SOURCES) for (const c of cand[q.qid][s].list) if (!uniq.has(c.key)) uniq.set(c.key, c);
    const items = [...uniq.values()];
    const passages = items.map((c) => passageOf(c) ?? (c.title || ''));
    const s = await scorePairs(name, q.query, passages, { cacheDir, batchSize: Number(args.batch || 4) });
    scores[q.qid] = Object.fromEntries(items.map((c, i) => [c.key, s[i]]));
    if (++n % 5 === 0) writeFileSync(file, JSON.stringify(scores)); // checkpoint
  }
  writeFileSync(file, JSON.stringify(scores));
  console.error(`scored ${n} new questions with ${name}`);
} else if (cmd === 'latency') {
  const name = args.reranker;
  const cand = readJson('cand_dev.json');
  const qs = questions().slice(0, Number(args.n || 20));
  await rerank(name, 'warm up', [kbCand(1, 'x')], () => 'x', { cacheDir }); // load the model first
  const ms = [];
  for (const q of qs) {
    const t = performance.now();
    await rerank(name, q.query, cand[q.qid].A1.list, passageOf, { cacheDir, batchSize: Number(args.batch || 4) });
    ms.push(performance.now() - t);
  }
  ms.sort((a, b) => a - b);
  const lat = existsSync(P('latency.json')) ? readJson('latency.json') : {};
  lat[name] = { n: ms.length, p50: ms[Math.floor(ms.length / 2)], p95: ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.95))] };
  writeFileSync(P('latency.json'), JSON.stringify(lat, null, 1));
  console.error(name, lat[name]);
} else if (cmd === 'assemble') {
  const cand = readJson(`cand_${split}.json`);
  const lat = existsSync(P('latency.json')) ? readJson('latency.json') : {};
  const tokens = (c) => (c.kb_id == null ? Math.ceil((c.text || '').length / 4) : Math.ceil(((docStmt.get(c.kb_id) || {}).content || '').length / 4));
  const rows = [];
  for (const rr of RERANKERS) {
    const sc = rr === 'none' ? null : (existsSync(P(`scores_${rr}_${split}.json`)) ? readJson(`scores_${rr}_${split}.json`) : null);
    if (rr !== 'none' && !sc) { console.error(`skip ${rr}: no scores`); continue; }
    for (const q of questions()) {
      if (sc && !sc[q.qid]) continue;
      const gold = new Set(q.gold);
      // Code set K: gold is a file path. A code hit is that file; a KB doc counts if it names the file.
      const isGold = q.gold_path
        ? (c) => c.key === `code:${q.gold_path}` || (c.kb_id != null && ((docStmt.get(c.kb_id) || {}).content || '').includes(q.gold_path.split('/').slice(-2).join('/')))
        : (c) => gold.has(c.kb_id);
      for (const s of SOURCES) {
        const { list, ms } = cand[q.qid][s];
        const ranked = sc ? list.map((c, i) => ({ c, i, v: sc[q.qid][c.key] })).sort((a, b) => b.v - a.v || a.i - b.i).map((x) => x.c) : list;
        const top = ranked.slice(0, 10);
        const keys = top.map((c) => c.key);
        const fg = top.findIndex(isGold);
        let tok = 0;
        for (let i = 0; i < (fg >= 0 ? fg + 1 : top.length); i++) tok += tokens(top[i]);
        const row = {
          arm: `${s}+${rr}`, source: s, reranker: rr, qid: q.qid, set: q.set, split: q.split,
          hit5: fg >= 0 && fg < 5, hit10: fg >= 0, rank: fg >= 0 ? fg + 1 : null, tokens_to_evidence: tok,
          retrieve_ms: ms, rerank_ms: rr === 'none' ? 0 : (lat[rr]?.p50 ?? NaN) * (list.length / POOL), pool: list.length, top10: keys,
        };
        if (q.superseded != null) {
          const cur = keys.indexOf(`kb:${q.gold[0]}`);
          const old = keys.indexOf(`kb:${q.superseded}`);
          row.stale_ok = cur >= 0 && (old < 0 || cur < old);
        }
        rows.push(row);
      }
    }
  }
  writeFileSync(args.out || P(`grid2_${split}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.error(`assembled ${rows.length} rows`);
} else {
  console.error('usage: grid2.mjs candidates|score|latency|assemble [--split dev|heldout|all] [--reranker name]');
  process.exit(2);
}
