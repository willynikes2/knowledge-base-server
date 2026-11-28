// cdc-search labelled-set run (PROTOCOL.md). Two stages, so held-out runs once:
//   node eval/catalog/run.mjs --dev <workdir>      noise at 0.15 (x3), the cutoff grid on dev, the choice
//   node eval/catalog/run.mjs --heldout <workdir>  held-out once at the choice and at 0.15; refuses a second run
// <workdir> holds the throwaway catalog DB and the stage files. Real MiniLM embedder and reranker.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalog } from '../../src/catalog/store.js';
import { upsertBatch, commitGeneration, docText } from '../../src/catalog/index.js';
import { loadVectors, catalogSearch } from '../../src/catalog/search.js';
import { generateEmbedding } from '../../src/embeddings/embed.js';
import { scorePairs } from '../../src/embeddings/rerank.js';
import { CORPUS } from './corpus.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const [stage, work] = process.argv.slice(2);
if (!['--dev', '--heldout'].includes(stage) || !work) {
  console.error('usage: run.mjs --dev|--heldout <workdir>');
  process.exit(2);
}
mkdirSync(work, { recursive: true });
const SEED = 8;
const SHIPPED = 0.15;
const CUTOFFS = [0.0, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4];
const TOP = 3;
const TODAY = '2026-11-28';

const { queries } = JSON.parse(readFileSync(join(HERE, 'queries.json'), 'utf8'));
const byKey = new Map(CORPUS.map(d => [`${d.media_type}:${d.tmdb_id}`, d]));
const label = (d) => `${d.title}|${d.year}`;
for (const q of queries) {
  for (const w of q.want || []) {
    if (!CORPUS.some(d => label(d) === w && d.media_type === q.scope.media_type)) throw new Error(`${q.id}: ${w} is not in the corpus`);
  }
}

// Seeded 50/50 split within each kind (mulberry32).
function rng(seed) {
  let a = seed;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rand = rng(SEED);
const split = { dev: [], heldout: [] };
for (const kind of ['find', 'none']) {
  const items = queries.filter(q => q.kind === kind);
  for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [items[i], items[j]] = [items[j], items[i]]; }
  split.dev.push(...items.slice(0, Math.ceil(items.length / 2)));
  split.heldout.push(...items.slice(Math.ceil(items.length / 2)));
}

const dbPath = join(work, 'catalog.db');
const fresh = !existsSync(dbPath);
const db = openCatalog(dbPath);
if (fresh) {
  await upsertBatch(db, 'eval', CORPUS, { embed: generateEmbedding });
  commitGeneration(db, 'eval');
}
const vectors = loadVectors(db);
const deps = { embed: generateEmbedding, rerank: (q, p) => scorePairs('minilm-l6', q, p, { maxLength: 128, batchSize: 20 }) };

async function score(set, minCosine) {
  const out = [];
  for (const q of set) {
    const { results } = await catalogSearch(db, vectors, q.q, { ...q.scope, today: TODAY }, { minCosine, rerankDeadlineMs: 10000 }, deps);
    const top = results.map(r => label(byKey.get(`${r.media_type}:${r.tmdb_id}`)));
    const pass = q.kind === 'find' ? top.slice(0, TOP).some(t => q.want.includes(t)) : results.length === 0;
    out.push({ id: q.id, kind: q.kind, pass, top: top.slice(0, 5), n: results.length });
  }
  return out;
}
const passes = (rows) => rows.filter(r => r.pass).length;
const byKind = (rows) => Object.fromEntries(['find', 'none'].map(k => [k, `${rows.filter(r => r.kind === k && r.pass).length}/${rows.filter(r => r.kind === k).length}`]));

if (stage === '--dev') {
  const reps = [];
  for (let i = 0; i < 3; i++) reps.push(await score(split.dev, SHIPPED));
  const flips = split.dev.filter((_, i) => new Set(reps.map(r => r[i].pass)).size > 1).length;
  const grid = [];
  for (const c of CUTOFFS) {
    const rows = c === SHIPPED ? reps[0] : await score(split.dev, c);
    grid.push({ cutoff: c, passes: passes(rows), of: rows.length, ...byKind(rows), rows });
  }
  const best = Math.max(...grid.map(g => g.passes));
  const near = grid.filter(g => g.passes >= best - flips)
    .sort((a, b) => Math.abs(a.cutoff - SHIPPED) - Math.abs(b.cutoff - SHIPPED) || b.cutoff - a.cutoff);
  const choice = near[0].cutoff;
  writeFileSync(join(work, 'dev.json'), JSON.stringify({ seed: SEED, noise_flips: flips, grid, choice }, null, 2));
  console.log(`dev: ${split.dev.length} queries (${byKind(reps[0]).find} find, ${byKind(reps[0]).none} none at 0.15), noise flips over 3 runs: ${flips}`);
  for (const g of grid) console.log(`  cutoff ${g.cutoff.toFixed(2)}: ${g.passes}/${g.of}  find ${g.find}  none ${g.none}`);
  console.log(`choice: ${choice}`);
} else {
  const devFile = join(work, 'dev.json');
  const heldFile = join(work, 'heldout.json');
  if (!existsSync(devFile)) throw new Error('run --dev first');
  if (existsSync(heldFile)) throw new Error('held-out already ran once; see heldout.json');
  const { choice } = JSON.parse(readFileSync(devFile, 'utf8'));
  const atChoice = await score(split.heldout, choice);
  const atShipped = choice === SHIPPED ? atChoice : await score(split.heldout, SHIPPED);
  writeFileSync(heldFile, JSON.stringify({ choice, at_choice: atChoice, at_shipped: atShipped }, null, 2));
  console.log(`held-out (${split.heldout.length} queries, run once):`);
  console.log(`  cutoff ${choice} (choice): ${passes(atChoice)}/${atChoice.length}  find ${byKind(atChoice).find}  none ${byKind(atChoice).none}`);
  console.log(`  cutoff ${SHIPPED} (shipped): ${passes(atShipped)}/${atShipped.length}  find ${byKind(atShipped).find}  none ${byKind(atShipped).none}`);
}
db.close();
