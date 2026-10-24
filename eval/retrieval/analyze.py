"""Summarise grid.jsonl: per-arm binary rates, paired bootstrap CI and exact McNemar vs the baseline arm.

python3 -I eval/retrieval/analyze.py grid.jsonl [--baseline A0+none] [--repeat other.jsonl]
"""
import json
import math
import random
import statistics
import sys
from collections import defaultdict

args = sys.argv[1:]
path = args[0]
baseline = args[args.index('--baseline') + 1] if '--baseline' in args else 'A0+none'
rows = [json.loads(l) for l in open(path) if l.strip()]


def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(p * len(xs)))] if xs else float('nan')


def mcnemar_p(b, c):
    n = b + c
    if n == 0:
        return 1.0
    k = min(b, c)
    tail = sum(math.comb(n, i) for i in range(k + 1)) / 2 ** n
    return min(1.0, 2 * tail)


def boot_ci(diffs, reps=10000, seed=1):
    rnd = random.Random(seed)
    n = len(diffs)
    means = sorted(sum(diffs[rnd.randrange(n)] for _ in range(n)) / n for _ in range(reps))
    return means[int(0.025 * reps)], means[int(0.975 * reps)]


by = defaultdict(dict)  # (set) -> arm -> {qid: row}
for r in rows:
    by[r['set']].setdefault(r['arm'], {})[r['qid']] = r
    if r['set'] in ('R', 'S'):
        by['R+S'].setdefault(r['arm'], {})[r['qid']] = r

if '--repeat' in args:
    other = [json.loads(l) for l in open(args[args.index('--repeat') + 1]) if l.strip()]
    same = sum(1 for o in other if any(o['arm'] == r['arm'] and o['qid'] == r['qid'] and o['top10'] == r['top10'] for r in rows))
    print(f"determinism: {same}/{len(other)} (arm, question) rankings identical across runs\n")

for s in sorted(by):
    arms = by[s]
    base = arms.get(baseline)
    print(f"=== set {s}  ({len(next(iter(arms.values())))} questions)  baseline {baseline}")
    hdr = f"{'arm':22} {'hit@5':>6} {'hit@10':>6} {'MRR':>5} {'tok→ev':>7} {'p50ms':>7} {'p95ms':>7}"
    if s == 'T':
        hdr += f" {'stale_ok':>8}"
    hdr += f" {'Δhit@5':>7} {'95% CI':>15} {'b/c':>6} {'p':>6}"
    print(hdr)
    for arm in sorted(arms, key=lambda a: -statistics.mean(r['hit5'] for r in arms[a].values())):
        rs = arms[arm]
        qids = sorted(rs)
        h5 = statistics.mean(rs[q]['hit5'] for q in qids)
        h10 = statistics.mean(rs[q]['hit10'] for q in qids)
        mrr = statistics.mean(1 / rs[q]['rank'] if rs[q]['rank'] else 0 for q in qids)
        tok = statistics.mean(rs[q]['tokens_to_evidence'] for q in qids)
        lat = [rs[q]['retrieve_ms'] + (rs[q]['rerank_ms'] if rs[q]['rerank_ms'] is not None else float('nan')) for q in qids]
        line = f"{arm:22} {h5:6.2f} {h10:6.2f} {mrr:5.2f} {tok:7.0f} {pct(lat, .5):7.0f} {pct(lat, .95):7.0f}"
        if s == 'T':
            line += f" {statistics.mean(rs[q]['stale_ok'] for q in qids):8.2f}"
        if base and arm != baseline:
            common = [q for q in qids if q in base]
            d = [int(rs[q]['hit5']) - int(base[q]['hit5']) for q in common]
            lo, hi = boot_ci(d)
            b = sum(1 for x in d if x > 0)
            c = sum(1 for x in d if x < 0)
            line += f" {statistics.mean(d):+7.2f} [{lo:+.2f},{hi:+.2f}] {b:>2}/{c:<2} {mcnemar_p(b, c):6.3f}"
        print(line)
    print()
