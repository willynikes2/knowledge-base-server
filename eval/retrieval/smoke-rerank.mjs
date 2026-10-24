// Smoke test: load each local reranker and score one relevant + one irrelevant passage.
import { scorePairs, RERANKERS } from '../../src/embeddings/rerank.js';

const cacheDir = process.env.KB_MODEL_CACHE || '/mnt/media-vol/kb-retrieval-pilot/models';
const q = 'how did we get IPTV streams working when the provider blocked the Hetzner IP';
const p = [
  'IPTV provider blocks VPS IPv4; route egress over IPv6 so the provider accepts the server',
  'Jellyfin library scan ran out of memory; pruned stale BaseItems rows',
];
for (const name of Object.keys(RERANKERS)) {
  const t = Date.now();
  try {
    const s = await scorePairs(name, q, p, { cacheDir });
    console.log(name, s.map((x) => x.toFixed(3)).join(' '), `${Date.now() - t}ms incl load`);
  } catch (e) {
    console.log(name, 'ERR', e.message.slice(0, 300));
  }
}
