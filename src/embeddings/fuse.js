// Reciprocal-rank fusion. Each list is an array of results with an `id`; earlier rank = more weight.
// No database import: shared by the notes KB (embeddings/search.js, code/search.js) and the catalog instance.
export function rrfFuse(lists, k = 60) {
  const score = new Map();
  const merged = new Map();
  for (const list of lists) {
    list.forEach((r, i) => {
      score.set(r.id, (score.get(r.id) || 0) + 1 / (k + i + 1));
      merged.set(r.id, { ...(merged.get(r.id) || {}), ...r });
    });
  }
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id, rrf]) => ({ ...merged.get(id), rrf_score: rrf }));
}
