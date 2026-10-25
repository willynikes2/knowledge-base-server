// Notes that hold credentials. Their bodies never go to a model (KB 4041 D1: automatic check + manual tag).
// The pattern set was widened after the 2026-10-24 Xerj export missed KB 555 (hex keys near "key", apikey= URLs).
// Strong shapes: vendor-prefixed keys, private keys, bearer tokens, long hex next to key/token.
const STRONG_PATTERNS = [
  /sk-[A-Za-z0-9_-]{20,}/,
  /sk-ant-/,
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_/,
  /xox[bap]-/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /(key|token|secret)[^\n]{0,40}\b[a-f0-9]{32,}\b/i,
  /\b[a-f0-9]{32,}\b[^\n]{0,40}(key|token)/i,
  /bearer\s+[A-Za-z0-9._-]{16,}/i,
];
// Generic "name = long value" shape. Right for notes (a false hit only hides a body from the reranker);
// too broad for code, where `token = request.headers.get(...)` is ordinary.
const GENERIC_ASSIGN = /(api[_-]?key|apikey|token|secret|password|passwd|x-api-key|auth)\W{0,4}[:=]\W{0,2}[A-Za-z0-9/+_\-.]{12,}/i;
const SECRET_PATTERNS = [...STRONG_PATTERNS, GENERIC_ASSIGN];

export function hasStrongSecret(text) {
  return STRONG_PATTERNS.some(re => re.test(String(text || '')));
}

export const WITHHELD = '[sensitive: withheld. Read it with kb_read and reveal_sensitive: true if you need it.]';

// Owner 2026-10-24 (D2): a sensitive body is returned only on an explicit request; search never shows it.
export function withholdBody(doc) {
  if (!doc || !isSensitive(doc)) return doc;
  return { ...doc, content: WITHHELD, sensitive: true };
}

// Strip text fields from a search result whose document is sensitive.
export function redactResult(row, doc) {
  if (!doc || !isSensitive(doc)) return row;
  const out = { ...row, sensitive: true };
  for (const f of ['snippet', 'chunk_preview', 'summary', 'content']) if (f in out) out[f] = WITHHELD;
  return out;
}

export function isSensitive(doc) {
  if (!doc) return false;
  const tags = String(doc.tags || '').toLowerCase().split(/[,\s]+/);
  if (tags.includes('sensitive')) return true;
  const text = `${doc.title || ''}\n${doc.content || ''}`;
  return SECRET_PATTERNS.some(re => re.test(text));
}
