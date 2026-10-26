"""Pre-registered reporting for the KB x harness study (PREREGISTRATION.md "Reporting"): paired differences with
95% task-cluster bootstrap CIs and odds ratios, per-stratum tables, cost per correct answer, and the pass-2
always-correct vs correct-once view. Primary tests stay in score.py (rep 1 only).

python3 -I eval/reliability/analyze.py <questions.jsonl> <runs.jsonl>
"""
import json
import random
import sys
from collections import defaultdict

import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location('score', Path(__file__).with_name('score.py'))
S = importlib.util.module_from_spec(spec)
spec.loader.exec_module(S)

ARMS = 'ABCDE'


def main(qpath, rpath, boots=5000, seed=20261026):
    qs = {q['qid']: q for q in S.load(qpath)}
    rows = [r for r in S.load(rpath) if not r.get('infra_error')]
    res = defaultdict(dict)  # (rep, arm) -> qid -> score dict
    cost = defaultdict(float)
    for r in rows:
        res[(r['rep'], r['arm'])][r['qid']] = S.score(qs[r['qid']], r)
        cost[(r['rep'], r['arm'])] += r.get('cost', 0)
    ans = [q for q in qs if qs[q]['answerable']]
    rnd = random.Random(seed)

    def ok(rep, arm, q):
        return res[(rep, arm)][q]['correct']

    print('PAIRED DIFFERENCES, rep 1, answerable (E minus other), 95% task-cluster bootstrap CI, odds ratio (discordant)')
    for other in 'ABCD':
        both = [q for q in ans if q in res[(1, 'E')] and q in res[(1, other)]]
        d = [ok(1, 'E', q) - ok(1, other, q) for q in both]
        est = sum(d) / len(d)
        bs = sorted(sum(rnd.choice(d) for _ in d) / len(d) for _ in range(boots))
        lo, hi = bs[int(.025 * boots)], bs[int(.975 * boots) - 1]
        b = sum(1 for x in d if x == 1); c = sum(1 for x in d if x == -1)
        orr = f'{b / c:.2f}' if c else 'inf'
        print(f'  E vs {other}: {100 * est:+.1f} pts [{100 * lo:+.1f}, {100 * hi:+.1f}]  E won {b}, lost {c}, OR {orr}')

    print('\nPER STRATUM, rep 1, correct / n (unanswerable = correct abstention)')
    strata = sorted({qs[q]['stratum'] for q in qs})
    print('  ' + 'stratum'.ljust(14) + ''.join(a.rjust(9) for a in ARMS))
    for s in strata:
        ids = [q for q in qs if qs[q]['stratum'] == s]
        cells = [f"{sum(ok(1, a, q) for q in ids if q in res[(1, a)])}/{sum(1 for q in ids if q in res[(1, a)])}" for a in ARMS]
        print('  ' + s.ljust(14) + ''.join(c.rjust(9) for c in cells))

    print('\nCOST, rep 1: total, per task, per correct answerable answer')
    for a in ARMS:
        n = len(res[(1, a)]); k = sum(ok(1, a, q) for q in ans if q in res[(1, a)])
        per = f'${cost[(1, a)] / k:.5f}' if k else 'n/a'
        print(f'  {a}: ${cost[(1, a)]:.4f}  ${cost[(1, a)] / n:.6f}/task  {per}/correct')

    print('\nPASS 2 (descriptive, not extra tasks): answerable correct in BOTH passes vs in AT LEAST ONE')
    for a in ARMS:
        both = [q for q in ans if q in res[(1, a)] and q in res[(2, a)]]
        always = sum(ok(1, a, q) and ok(2, a, q) for q in both)
        once = sum(ok(1, a, q) or ok(2, a, q) for q in both)
        r2 = sum(ok(2, a, q) for q in both)
        print(f'  {a}: always {always}/{len(both)}  at-least-once {once}/{len(both)}  rep2 alone {r2}/{len(both)}')

    print('\nHALLUCINATION on unanswerable, rep 1 and rep 2')
    neg = [q for q in qs if not qs[q]['answerable']]
    for a in ARMS:
        h = [sum(res[(rep, a)][q]['hallucinated'] for q in neg if q in res[(rep, a)]) for rep in (1, 2)]
        print(f'  {a}: rep1 {h[0]}/{len(neg)}  rep2 {h[1]}/{len(neg)}')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
