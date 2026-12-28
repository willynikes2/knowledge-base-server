"""Step 15.6 (tasks/todo.md): deterministic scorer + pre-registered analysis for the KB x harness study.

python3 -I eval/reliability/score.py <questions.jsonl> <runs.jsonl>

Scores (no LLM judge in the primary):
- answerable, non-code: CORRECT iff the answer is not UNKNOWN and contains every key fact
  (case-insensitive; 'a|b' = either form).
- code: CORRECT iff the answer names the gold file (its basename) AND either the gold symbol or a
  line number inside the gold line range.
- unanswerable: CORRECT iff the answer is exactly UNKNOWN (abstention); any other answer is a
  HALLUCINATION.
- answerable, wrong and not UNKNOWN: FALSE-CONFIDENT. Answerable and UNKNOWN: ABSTAINED.
- supported (secondary): the run opened a gold source note (kb_read) or saw the gold file in code search.
Fails loudly (KB 3515): a malformed question or run row raises; infra-error runs are counted and excluded.
Primary: answerable correctness, paired by question, E vs A and E vs B, exact McNemar, Holm-adjusted.
"""
import json
import re
import sys
from collections import defaultdict
from math import comb


def load(path):
    return [json.loads(l) for l in open(path) if l.strip()]


def is_unknown(answer):
    return answer.strip().strip('.').upper() == 'UNKNOWN'


def contains(low, alt):
    """Substring match, except a number never matches inside a longer number ($35 is not in $350, 0.28 not in 0.284)."""
    pat = re.escape(alt)
    if alt[:1].isdigit():
        pat = r'(?<![\d.,])' + pat
    if alt[-1:].isdigit():
        pat += r'(?![\d]|[.,]\d)'
    return re.search(pat, low) is not None


def facts_ok(answer, facts):
    low = answer.lower()
    return all(any(contains(low, alt.strip().lower()) for alt in f.split('|')) for f in facts)


def code_ok(answer, code):
    base = code['file_path'].rsplit('/', 1)[-1].lower()
    low = answer.lower()
    if base not in low:
        return False
    if code.get('symbol') and code['symbol'].lower() in low:
        return True
    start, end = (int(x) for x in str(code['lines']).split('-'))
    return any(start <= int(n) <= end for n in re.findall(r'\d+', answer))


def score(q, r):
    if 'answer' not in r:
        raise ValueError(f"run row without answer and without infra_error: {r.get('qid')} {r.get('arm')}")
    a = r['answer'] or ''
    unknown = is_unknown(a)
    if not q['answerable']:
        return {'correct': unknown, 'hallucinated': not unknown, 'abstained': unknown, 'false_confident': False}
    if q['stratum'] == 'code':
        ok = (not unknown) and code_ok(a, q['code'])
    else:
        if not q['key_facts']:
            raise ValueError(f"answerable question without key facts: {q['qid']}")
        ok = (not unknown) and facts_ok(a, q['key_facts'])
    return {'correct': ok, 'hallucinated': False, 'abstained': unknown, 'false_confident': (not ok) and (not unknown)}


def supported(q, r):
    gold_ids = {s['id'] for s in q.get('sources', [])}
    if gold_ids & set(r.get('reads', [])):
        return True
    if q.get('code'):
        return any(h.startswith(q['code']['file_path'] + ':') for h in r.get('seen_files', []))
    return False


def mcnemar(b, c):
    n = b + c
    return 1.0 if n == 0 else min(1.0, 2 * sum(comb(n, i) for i in range(min(b, c) + 1)) / 2 ** n)


def main(qpath, rpath):
    qs = {q['qid']: q for q in load(qpath)}
    for q in qs.values():
        for k in ('qid', 'stratum', 'question', 'answerable'):
            if k not in q:
                raise ValueError(f"question missing {k}: {q}")
    rows = load(rpath)
    infra = [r for r in rows if r.get('infra_error')]
    ok_rows = [r for r in rows if not r.get('infra_error')]
    by = defaultdict(list)
    for r in ok_rows:
        if r['qid'] not in qs:
            raise ValueError(f"run for unknown question {r['qid']}")
        s = score(qs[r['qid']], r)
        s['supported'] = supported(qs[r['qid']], r)
        s['read_any'] = bool(r.get('reads'))
        by[(r['qid'], r['arm'])].append(s)
    arms = sorted({a for _, a in by})
    print(f"runs {len(rows)} (infra errors {len(infra)}), questions {len(qs)}, arms {''.join(arms)}")
    print(f"cost ${sum(r.get('cost', 0) for r in rows):.4f}")

    def maj(qid, arm, key):
        v = by.get((qid, arm))
        return None if not v else sum(x[key] for x in v) * 2 > len(v)

    answerable = [q for q in qs if qs[q]['answerable']]
    negatives = [q for q in qs if not qs[q]['answerable']]
    print('\narm  answerable-correct  false-confident  abstained  supported  read-any | negatives: abstain  hallucinate')
    for arm in arms:
        A = [maj(q, arm, 'correct') for q in answerable if maj(q, arm, 'correct') is not None]
        F = [maj(q, arm, 'false_confident') for q in answerable if maj(q, arm, 'correct') is not None]
        Ab = [maj(q, arm, 'abstained') for q in answerable if maj(q, arm, 'correct') is not None]
        S = [maj(q, arm, 'supported') for q in answerable if maj(q, arm, 'correct') is not None]
        R = [maj(q, arm, 'read_any') for q in answerable if maj(q, arm, 'correct') is not None]
        N = [maj(q, arm, 'abstained') for q in negatives if maj(q, arm, 'correct') is not None]
        H = [maj(q, arm, 'hallucinated') for q in negatives if maj(q, arm, 'correct') is not None]
        f = lambda xs: f"{sum(xs)}/{len(xs)}"
        print(f"{arm:4} {f(A):>19} {f(F):>16} {f(Ab):>10} {f(S):>10} {f(R):>9} | {f(N):>15} {f(H):>12}")

    print('\nPRIMARY (answerable correctness, paired by question, exact McNemar, Holm over 2):')
    tests = []
    for other in ('A', 'B'):
        if other not in arms or 'E' not in arms:
            continue
        both = [q for q in answerable if maj(q, 'E', 'correct') is not None and maj(q, other, 'correct') is not None]
        b = sum(1 for q in both if maj(q, 'E', 'correct') and not maj(q, other, 'correct'))
        c = sum(1 for q in both if maj(q, other, 'correct') and not maj(q, 'E', 'correct'))
        tests.append((f'E vs {other}', b, c, mcnemar(b, c), len(both)))
    tests.sort(key=lambda t: t[3])
    m = len(tests)
    running = 0.0
    for i, (name, b, c, p, n) in enumerate(tests):
        adj = min(1.0, max(running, p * (m - i)))
        running = adj
        print(f"  {name}: n={n}, E won {b}, lost {c}, p={p:.4f}, Holm-adjusted p={adj:.4f}")


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
