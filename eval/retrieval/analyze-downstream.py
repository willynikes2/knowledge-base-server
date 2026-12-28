"""Pre-registered analysis for the downstream eval v2 (tasks/todo.md step 9).

python3 -I eval/retrieval/analyze-downstream.py /mnt/media-vol/kb-retrieval-pilot/downstream_runs.jsonl
Per question x arm: majority (>= 2 of the completed reps) of facts_ok (primary) and gold_retrieved (secondary).
Primary test: exact two-sided paired (McNemar) test across questions, NEW vs OLD.
"""
import json
import sys
from collections import defaultdict
from math import comb

rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
ok = [r for r in rows if not r.get('infra_error')]
errs = len(rows) - len(ok)
keys = {r['keyfacts'] for r in rows}

by = defaultdict(list)  # (qid, arm) -> rows
for r in ok:
    by[(r['qid'], r['arm'])].append(r)
qids = sorted({q for q, _ in by})


def majority(qid, arm, field):
    rs = by.get((qid, arm), [])
    return sum(bool(r[field]) for r in rs) * 2 > len(rs) if rs else None


def exact_mcnemar(b, c):
    n = b + c
    if n == 0:
        return 1.0
    tail = sum(comb(n, i) for i in range(0, min(b, c) + 1)) / 2 ** n
    return min(1.0, 2 * tail)


print(f'runs {len(rows)} (infra errors {errs}), questions {len(qids)}, keyfacts {sorted(keys)}')
print(f'cost ${sum(r.get("cost", 0) for r in rows):.4f}, tokens {sum(r.get("tokens", 0) for r in rows)}')
for field, label in (('facts_ok', 'PRIMARY  answer has every key fact'), ('gold_retrieved', 'SECONDARY right note in its search results')):
    old = {q: majority(q, 'old', field) for q in qids}
    new = {q: majority(q, 'new', field) for q in qids}
    both = [q for q in qids if old[q] is not None and new[q] is not None]
    b = sum(1 for q in both if new[q] and not old[q])  # NEW won
    c = sum(1 for q in both if old[q] and not new[q])  # OLD won
    print(f'\n{label}')
    print(f'  questions: OLD {sum(old[q] for q in both)}/{len(both)}  NEW {sum(new[q] for q in both)}/{len(both)}')
    print(f'  NEW won {b}, OLD won {c}, exact two-sided p = {exact_mcnemar(b, c):.3f}')
    for arm in ('old', 'new'):
        rs = [r for r in ok if r['arm'] == arm]
        print(f'  per run {arm}: {sum(bool(r[field]) for r in rs)}/{len(rs)}')

# v3 secondary: this file vs another run (e.g. without the read rule), per arm, facts_ok majority, paired by question.
if '--compare' in sys.argv:
    other_rows = [json.loads(l) for l in open(sys.argv[sys.argv.index('--compare') + 1]) if l.strip()]
    other_by = defaultdict(list)
    for r in other_rows:
        if not r.get('infra_error'):
            other_by[(r['qid'], r['arm'])].append(r)

    def other_majority(qid, arm):
        rs = other_by.get((qid, arm), [])
        return sum(bool(r['facts_ok']) for r in rs) * 2 > len(rs) if rs else None

    print('\nSECONDARY this run vs --compare run, answer has every key fact (per-question majority)')
    for arm in ('old', 'new'):
        both = [q for q in qids if majority(q, arm, 'facts_ok') is not None and other_majority(q, arm) is not None]
        b = sum(1 for q in both if majority(q, arm, 'facts_ok') and not other_majority(q, arm))
        c = sum(1 for q in both if other_majority(q, arm) and not majority(q, arm, 'facts_ok'))
        print(f'  {arm}: this {sum(majority(q, arm, "facts_ok") for q in both)}/{len(both)} vs other {sum(other_majority(q, arm) for q in both)}/{len(both)}; this won {b}, other won {c}, exact p = {exact_mcnemar(b, c):.3f}')

# Descriptive only: tool use.
for arm in ('old', 'new'):
    rs = [r for r in ok if r['arm'] == arm]
    print(f'\ntool use {arm}: searched {sum(1 for r in rs if r["searches"])}/{len(rs)}, read a note {sum(1 for r in rs if r["reads"])}/{len(rs)}, read the gold note {sum(1 for r in rs if r.get("gold_read"))}/{len(rs)}')
