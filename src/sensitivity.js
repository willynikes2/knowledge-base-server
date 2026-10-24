// Notes that hold credentials. Their bodies never go to a model (KB 4041 D1: automatic check + manual tag).
// The pattern set was widened after the 2026-10-24 Xerj export missed KB 555 (hex keys near "key", apikey= URLs).
const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{20,}/,
  /sk-ant-/,
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_/,
  /xox[bap]-/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /(api[_-]?key|apikey|token|secret|password|passwd|x-api-key|auth)\W{0,4}[:=]\W{0,2}[A-Za-z0-9/+_\-.]{12,}/i,
  /(key|token|secret)[^\n]{0,40}\b[a-f0-9]{32,}\b/i,
  /\b[a-f0-9]{32,}\b[^\n]{0,40}(key|token)/i,
  /bearer\s+[A-Za-z0-9._-]{16,}/i,
];

export function isSensitive(doc) {
  if (!doc) return false;
  const tags = String(doc.tags || '').toLowerCase().split(/[,\s]+/);
  if (tags.includes('sensitive')) return true;
  const text = `${doc.title || ''}\n${doc.content || ''}`;
  return SECRET_PATTERNS.some(re => re.test(text));
}
