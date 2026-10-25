// Pre-registered supersession eval (tasks/todo.md step 14) on the EVAL COPY.
// Set T: newer-above-older within the top 10 (stale_ok), with and without supersession; clean R+S dev hit@5.
import Database from 'better-sqlite3';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { setDbForTesting } from '../../src/db.js';
import { hybridSearch } from '../../src/embeddings/search.js';
import { getLinks, resetLinksCache } from '../../src/supersession.js';

const pilot = process.argv[2] || '/mnt/media-vol/kb-retrieval-pilot';
const P = (f) => join(pilot, f);
const db = new Database(P('kb_eval.db'), { readonly: true });
setDbForTesting(db);
resetLinksCache();
const links = getLinks();
const T = JSON.parse(readFileSync(P('set_T.json'), 'utf8'));
const RS = ['R', 'S'].flatMap((s) => JSON.parse(readFileSync(P(`set_${s}.json`), 'utf8'))).filter((q) => q.split === 'dev');

const res = { links: links.size, T: {}, clean: {} };
for (const on of [false, true]) {
  let ok = 0;
  const detail = [];
  for (const q of T) {
    const ids = (await hybridSearch(q.query, { limit: 10 }, { supersedeOn: on, links })).map((r) => r.id);
    const cur = ids.indexOf(q.gold[0]);
    const old = ids.indexOf(q.superseded);
    const pass = cur >= 0 && (old < 0 || cur < old);
    if (pass) ok++;
    detail.push(`${q.qid}:${pass ? 'ok' : `cur=${cur} old=${old}`}`);
  }
  res.T[on ? 'on' : 'off'] = { stale_ok: ok, n: T.length, detail };
  let hit = 0;
  for (const q of RS) {
    const ids = (await hybridSearch(q.query, { limit: 5 }, { supersedeOn: on, links })).map((r) => r.id);
    if (ids.some((id) => q.gold.includes(id))) hit++;
  }
  res.clean[on ? 'on' : 'off'] = { hit5: hit, n: RS.length };
}
writeFileSync(P('supersession_eval.json'), JSON.stringify(res, null, 1));
console.log(JSON.stringify(res, null, 1));
