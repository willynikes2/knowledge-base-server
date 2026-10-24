// Measure resident memory of the query embedder + MiniLM reranker in one process.
import { generateEmbedding } from '../../src/embeddings/embed.js';
import { scorePairs } from '../../src/embeddings/rerank.js';

const mb = () => Math.round(process.memoryUsage().rss / 1048576);
console.log('baseline', mb(), 'MB');
await generateEmbedding('warm up the embedder');
console.log('after embedder', mb(), 'MB');
await scorePairs('minilm-l6', 'warm up', ['one passage', 'two passage'], { cacheDir: process.env.KB_MODEL_CACHE });
console.log('after reranker', mb(), 'MB');
const t = performance.now();
await scorePairs('minilm-l6', 'how did we fix the iptv block', new Array(30).fill('a passage of moderate length '.repeat(40)), { cacheDir: process.env.KB_MODEL_CACHE });
console.log('30-pair rerank', Math.round(performance.now() - t), 'ms; rss', mb(), 'MB');
