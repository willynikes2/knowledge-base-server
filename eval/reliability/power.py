"""Step 15.7: paired power simulation for the primary tests (exact McNemar, Holm over 2, alpha 0.05).

Each question gets a latent difficulty shared by both arms (that pairing is why a paired test beats the
independent-proportions planning numbers in KB 4377). Arm success = Bernoulli(sigmoid(arm_logit + difficulty)).
python3 -I eval/reliability/power.py
"""
import math
import random
from math import comb


def mcnemar(b, c):
    n = b + c
    return 1.0 if n == 0 else min(1.0, 2 * sum(comb(n, i) for i in range(min(b, c) + 1)) / 2 ** n)


def logit(p):
    return math.log(p / (1 - p))


def sig(x):
    return 1 / (1 + math.exp(-x))


def power(p_other, p_e, n, sd, alpha=0.025, sims=2000, seed=1):
    """alpha 0.025 = the conservative per-test level for Holm over two primaries."""
    rnd = random.Random(seed)
    # pick arm logits so the MARGINAL rates match p_other / p_e under the difficulty spread
    def marginal(l):
        return sum(sig(l + rnd2.gauss(0, sd)) for _ in range(4000)) / 4000
    rnd2 = random.Random(seed + 1)

    def solve(target):
        lo, hi = -10.0, 10.0
        for _ in range(40):
            mid = (lo + hi) / 2
            if marginal(mid) < target:
                lo = mid
            else:
                hi = mid
        return (lo + hi) / 2
    lo, le = solve(p_other), solve(p_e)
    hits = 0
    for _ in range(sims):
        b = c = 0
        for _ in range(n):
            d = rnd.gauss(0, sd)
            o = rnd.random() < sig(lo + d)
            e = rnd.random() < sig(le + d)
            b += e and not o
            c += o and not e
        hits += mcnemar(b, c) < alpha
    return hits / sims


if __name__ == '__main__':
    n = 235  # answerable questions (frozen set)
    print(f"n={n} answerable questions, exact McNemar at alpha 0.025 (Holm, 2 primaries)")
    print("scenario                     sd=0 (independent)  sd=1.0  sd=1.5")
    for name, po, pe in [('E vs B  28% -> 40%', .28, .40), ('E vs B  30% -> 38%', .30, .38),
                         ('E vs B  30% -> 44%', .30, .44), ('E vs A   5% -> 40%', .05, .40)]:
        row = [power(po, pe, n, sd, sims=600) for sd in (0.0, 1.0, 1.5)]
        print(f"{name:28} {row[0]:>17.2f} {row[1]:>7.2f} {row[2]:>7.2f}")
