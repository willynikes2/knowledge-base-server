// Local cross-encoder reranking (KB 4041: no hosted reranker, CPU-only, never sees sensitive text).
// Models run through transformers.js ONNX, the same runtime as embed.js.

export const RERANKERS = {
  'minilm-l6': 'Xenova/ms-marco-MiniLM-L-6-v2',
  'bge-base': 'Xenova/bge-reranker-base',
  'bge-v2-m3': 'onnx-community/bge-reranker-v2-m3-ONNX',
  'mxbai-base': 'mixedbread-ai/mxbai-rerank-base-v1',
};

const loaded = new Map(); // name -> Promise<{ tokenizer, model }>

async function load(name, { dtype = 'q8', cacheDir, threads = 4 } = {}) {
  const id = RERANKERS[name];
  if (!id) throw new Error(`unknown reranker: ${name}`);
  if (!loaded.has(name)) {
    const p = (async () => {
      const { AutoTokenizer, AutoModelForSequenceClassification, env } = await import('@huggingface/transformers');
      if (cacheDir) env.cacheDir = cacheDir;
      const tokenizer = await AutoTokenizer.from_pretrained(id);
      const model = await AutoModelForSequenceClassification.from_pretrained(id, {
        dtype,
        session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 },
      });
      return { tokenizer, model };
    })().catch((err) => {
      loaded.delete(name); // let the next call retry
      throw err;
    });
    loaded.set(name, p);
  }
  return loaded.get(name);
}

// Score (query, passage) pairs. Higher = more relevant. Batched to bound memory.
export async function scorePairs(name, query, passages, { batchSize = 8, maxLength = 512, ...opts } = {}) {
  const { tokenizer, model } = await load(name, opts);
  const scores = [];
  for (let i = 0; i < passages.length; i += batchSize) {
    const batch = passages.slice(i, i + batchSize);
    const inputs = tokenizer(new Array(batch.length).fill(query), {
      text_pair: batch,
      padding: true,
      truncation: true,
      max_length: maxLength,
    });
    const { logits } = await model(inputs);
    const [rows, cols] = logits.dims;
    for (let r = 0; r < rows; r++) scores.push(logits.data[r * cols + cols - 1]);
  }
  return scores;
}

// Rerank candidates in place order. `passageOf(c)` returns the text the model may see;
// callers must return null for sensitive documents so their bodies never reach the model.
export async function rerank(name, query, candidates, passageOf, opts = {}) {
  if (!candidates.length) return [];
  const passages = candidates.map((c) => passageOf(c) ?? (c.title || ''));
  const scores = await scorePairs(name, query, passages, opts);
  return candidates
    .map((c, i) => ({ ...c, rerank_score: scores[i] }))
    .sort((a, b) => b.rerank_score - a.rerank_score);
}
