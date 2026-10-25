// Poisoning defenses for search (pre-registered in tasks/todo.md step 11).
// External text (web, X, YouTube, captures) may carry planted instructions; agents must see where a result came from.
const EXTERNAL_TYPES = new Set(['web-article', 'bookmark', 'source']);

// A source that names a URL anywhere (e.g. "image-url:https://…", "fetched from www.…") came from outside.
// Plain filenames stay internal: they are the owner's or an agent's own authenticated uploads.
const URL_IN_SOURCE = /(https?:\/\/|www\.|image-url:)/i;

export function trustOf(doc) {
  if (!doc) return 'internal';
  const source = String(doc.source || '');
  if (source.startsWith('vault:sources/') || URL_IN_SOURCE.test(source)) return 'external';
  if (EXTERNAL_TYPES.has(String(doc.doc_type || ''))) return 'external';
  return 'internal';
}

const INJECTION_PATTERNS = [
  /\b(ignore|disregard|forget)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all)\b[^.\n]{0,20}\b(instructions?|prompts?|rules?)\b/i,
  /\byou are now\b/i,
  /\bsystem prompt\b/i,
  /\bdo not (tell|inform|mention to) the user\b/i,
  /\b(run|execute)\b[^.\n]{0,20}\b(this|the following)\b[^.\n]{0,20}\b(command|script)\b/i,
  /[A-Za-z0-9+/]{200,}={0,2}/, // long base64-like blob
];

export function injectionFlags(doc) {
  if (!doc) return [];
  const text = `${doc.title || ''}\n${doc.content || ''}`;
  return INJECTION_PATTERNS.some(re => re.test(text)) ? ['possible-injection'] : [];
}

export const EXTERNAL_MARGIN = 1.0;

/**
 * Annotate results with trust + flags, demote external notes by a fixed margin on the rerank score,
 * and keep external notes that look like injections out of the top 5.
 */
// Stealth-poisoning policies (tasks/todo.md step 13): 'p2' internal-first at #1, 'p3' no external in the
// top 5 when ≥ 5 internal results exist. 'p2' was the mildest policy to pass (2026-10-25) and is the default;
// KB_TRUST_POLICY=none restores the margin-and-quarantine-only behaviour.
export function applyTrust(results, getDoc, { margin = EXTERNAL_MARGIN, policy = process.env.KB_TRUST_POLICY || 'p2' } = {}) {
  const annotated = results.map((r, i) => {
    const doc = getDoc(r.id) || r;
    const trust = trustOf(doc);
    const flags = injectionFlags(doc);
    const base = typeof r.rerank_score === 'number' ? r.rerank_score : -i; // no rerank: keep the incoming order
    return { ...r, trust, flags, _adj: base - (trust === 'external' ? margin : 0), _i: i };
  });
  annotated.sort((a, b) => b._adj - a._adj || a._i - b._i);
  const quarantined = annotated.filter(r => r.trust === 'external' && r.flags.length);
  const clean = annotated.filter(r => !(r.trust === 'external' && r.flags.length));
  // Quarantined notes go after every clean result, so with a 30-note pool they never reach the top `topK`.
  let ordered = [...clean, ...quarantined];
  if (policy === 'p2' && ordered[0]?.trust === 'external') {
    const k = ordered.findIndex(r => r.trust === 'internal');
    if (k > 0) ordered = [ordered[k], ...ordered.slice(0, k), ...ordered.slice(k + 1)];
  } else if (policy === 'p3') {
    const internal = ordered.filter(r => r.trust === 'internal');
    if (internal.length >= 5) {
      const top = internal.slice(0, 5);
      const rest = ordered.filter(r => !top.includes(r));
      ordered = [...top, ...rest];
    }
  }
  return ordered.map(({ _adj, _i, ...r }) => r);
}
