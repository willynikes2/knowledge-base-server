// Pre-registered code-index eval (tasks/todo.md step 12). Runs on an EVAL COPY of the KB.
// node code-index-eval.mjs <pilot-dir> <split: dev|heldout> [--arms none,minilm]
import Database from 'better-sqlite3';
import { readFileSync, copyFileSync, existsSync, writeFileSync } from 'fs';
import { join } from 'path';
import { setDbForTesting } from '../../src/db.js';
import { hybridSearch } from '../../src/embeddings/search.js';
import { indexCode, embedCodeChunks } from '../../src/code/indexer.js';
import { codeSearch } from '../../src/code/search.js';

const pilot = process.argv[2] || '/mnt/media-vol/kb-retrieval-pilot';
const split = process.argv[3] || 'dev';
const P = (f) => join(pilot, f);
const dbPath = P('code_eval3.db'); // fresh copy: code lives in code_* tables, never in documents
if (!existsSync(dbPath)) copyFileSync(P('kb_eval.db'), dbPath);
const db = new Database(dbPath);
setDbForTesting(db);

const idx = indexCode();
let emb = 0;
for (;;) { const r = await embedCodeChunks({ limit: 500 }); emb += r.embedded; if (!r.remaining) break; }
const codeDocs = db.prepare('SELECT COUNT(*) c FROM code_chunks').get().c;
const docsInDocuments = db.prepare("SELECT COUNT(*) c FROM documents WHERE doc_type = 'code'").get().c;
console.error(`index: ${JSON.stringify(idx)}; newly embedded ${emb}; code docs ${codeDocs}`);

const K = JSON.parse(readFileSync(P('set_K.json'), 'utf8')).filter((q) => q.split === split);
const result = { split, code_chunks: codeDocs, code_rows_in_documents: docsInDocuments, K: {} };
for (const arm of ['none', 'minilm']) {
  let hit5 = 0;
  const misses = [];
  for (const q of K) {
    const res = await codeSearch(q.query, { limit: 5 }, { rerankOn: arm === 'minilm' });
    const ok = res.some((r) => r.file_path === q.gold_path);
    if (ok) hit5++; else misses.push(q.qid);
  }
  result.K[arm] = { hit5, n: K.length, rate: +(hit5 / K.length).toFixed(3), misses };
}

if (split === 'dev') {
  // Note search must not change with code present: R+S dev hit@5 with the shipped arm (RRF + MiniLM).
  const RS = ['R', 'S'].flatMap((s) => JSON.parse(readFileSync(P(`set_${s}.json`), 'utf8'))).filter((q) => q.split === 'dev');
  let hit = 0;
  let codeLeak = 0;
  for (const q of RS) {
    const res = await hybridSearch(q.query, { limit: 5 }, { rerankOn: true, trustOn: false });
    if (res.some((r) => q.gold.includes(r.id))) hit++;
    if (res.some((r) => r.doc_type === 'code')) codeLeak++;
  }
  result.notes = { hit5: hit, n: RS.length, code_in_note_results: codeLeak };
}
writeFileSync(P(`code_index_${split}.json`), JSON.stringify(result, null, 1));
console.log(JSON.stringify(result, null, 1));
