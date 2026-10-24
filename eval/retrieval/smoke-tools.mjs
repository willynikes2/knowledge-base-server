// Smoke test: call the real kb_search / kb_search_smart / kb_context handlers in "server" mode
// against the EVAL COPY of the KB (embeddings backfilled). Prints top hits and latency.
import Database from 'better-sqlite3';
import { setDbForTesting } from '../../src/db.js';
import { setLocalSearch } from '../../src/embeddings/search.js';
import { getToolDefinitions } from '../../src/tools.js';

setDbForTesting(new Database(process.argv[2] || '/mnt/media-vol/kb-retrieval-pilot/kb_eval.db', { readonly: false }));
setLocalSearch(true);
const tools = Object.fromEntries(getToolDefinitions().map((t) => [t.name, t]));
const queries = [
  'how did we get IPTV streams working when the provider blocked the Hetzner server',
  'TorBox news 482 reset password',
  'jellyfin library scan out of memory',
];
for (const name of ['kb_search', 'kb_search_smart', 'kb_context']) {
  for (const q of queries) {
    const t = performance.now();
    const res = await tools[name].handler({ query: q, limit: 3 });
    const ms = Math.round(performance.now() - t);
    const text = res.content[0].text;
    const json = JSON.parse(text.slice(text.indexOf('[')));
    console.log(`${name} ${ms}ms | ${q.slice(0, 40)} -> ${json.map((r) => `${r.id}:${(r.title || '').slice(0, 40)} [${r.retrieval || ''}]`).join(' | ')}`);
  }
}
