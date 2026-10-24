"""Render the live KB retrieval bake-off page from grid rows + a status file.

python3 -I eval/retrieval/report.py <grid.jsonl> <status.json> <out.html>
"""
import html
import json
import math
import random
import statistics
import sys
from collections import defaultdict

grid_path, status_path, out_path = sys.argv[1:4]
rows = [json.loads(l) for l in open(grid_path) if l.strip()]
status = json.load(open(status_path))
BASE = 'A0+none'
SRC = {'A0': 'Keyword search (today)', 'A1': 'Keyword + semantic, current merge', 'A2': 'Keyword + semantic, RRF merge',
       'B': 'Xerj', 'C': 'Keyword + semantic + Xerj'}
RR = {'none': 'no reranker', 'minilm-l6': 'MiniLM-L6', 'bge-base': 'bge-base', 'bge-v2-m3': 'bge-v2-m3', 'mxbai-base': 'mxbai-base'}
SETS = [('R+S', 'Real + paraphrased questions', 'The main score. Real agent searches (R) plus questions written from a document without seeing any search engine (S).'),
        ('R', 'Real agent searches', 'Queries agents actually typed, with the doc they opened next as the answer. Leans toward today\'s search, since agents opened what it showed them.'),
        ('S', 'Paraphrased questions', 'Written blind from a random document; leans toward semantic search.'),
        ('T', 'Superseded notes', 'Both an old and a newer note answer it; the newer one should rank first.'),
        ('K', 'Code questions', 'Where is the code that does X. KB arms count a hit when a returned note names the file.')]


def boot_ci(d, reps=4000, seed=1):
    rnd = random.Random(seed)
    n = len(d)
    m = sorted(sum(d[rnd.randrange(n)] for _ in range(n)) / n for _ in range(reps))
    return m[int(.025 * reps)], m[int(.975 * reps)]


def mcnemar(b, c):
    n = b + c
    if not n:
        return 1.0
    return min(1.0, 2 * sum(math.comb(n, i) for i in range(min(b, c) + 1)) / 2 ** n)


by = defaultdict(lambda: defaultdict(dict))
for r in rows:
    by[r['set']][r['arm']][r['qid']] = r
    if r['set'] in ('R', 'S'):
        by['R+S'][r['arm']][r['qid']] = r


def stats(s):
    arms = by.get(s)
    if not arms or BASE not in arms:
        return None
    base = arms[BASE]
    out = []
    for arm, rs in arms.items():
        q = [k for k in rs if k in base]
        if len(q) < len(base):
            continue  # arm not finished for this set
        lat = sorted(rs[k]['retrieve_ms'] + (rs[k]['rerank_ms'] or 0) for k in q)
        d = [int(rs[k]['hit5']) - int(base[k]['hit5']) for k in q]
        lo, hi = boot_ci(d)
        b, c = sum(x > 0 for x in d), sum(x < 0 for x in d)
        st = [rs[k].get('stale_ok') for k in q if 'stale_ok' in rs[k]]
        out.append(dict(arm=arm, src=arm.split('+')[0], rr=arm.split('+')[1], n=len(q),
                        hit5=statistics.mean(rs[k]['hit5'] for k in q), hit10=statistics.mean(rs[k]['hit10'] for k in q),
                        mrr=statistics.mean(1 / rs[k]['rank'] if rs[k]['rank'] else 0 for k in q),
                        tok=statistics.mean(rs[k]['tokens_to_evidence'] for k in q), p50=lat[len(lat) // 2],
                        delta=statistics.mean(d), lo=lo, hi=hi, b=b, c=c, p=mcnemar(b, c),
                        stale=statistics.mean(st) if st else None))
    out.sort(key=lambda a: (-a['hit5'], a['p50']))
    return out


def esc(x):
    return html.escape(str(x))


def fmt_ms(ms):
    return f"{ms:.0f} ms" if ms < 1000 else f"{ms / 1000:.1f} s"


def verdict(a):
    if a['arm'] == BASE:
        return '<span class="pill base">baseline</span>'
    if a['lo'] > 0 and a['p'] < 0.05:
        return '<span class="pill win">beats baseline</span>'
    if a['hi'] < 0:
        return '<span class="pill loss">worse</span>'
    if a['delta'] > 0:
        return '<span class="pill lean">ahead, not proven</span>'
    return '<span class="pill tie">no gain</span>'


LO, HI = 0.3, 1.0


def x(v):
    return max(0, min(100, (v - LO) / (HI - LO) * 100))


def table(s, label, blurb):
    st = stats(s)
    if not st:
        return f'<section class="set"><h3>{esc(label)}</h3><p class="muted">Not scored yet.</p></section>'
    base = next(a for a in st if a['arm'] == BASE)
    trs = []
    for a in st:
        whisk = ''
        if a['arm'] != BASE:
            whisk = (f'<span class="ci" style="left:{x(base["hit5"] + a["lo"]):.1f}%;'
                     f'width:{max(0.6, x(base["hit5"] + a["hi"]) - x(base["hit5"] + a["lo"])):.1f}%"></span>')
        stale = f'<td class="num">{a["stale"]:.2f}</td>' if s == 'T' else ''
        trs.append(
            f'<tr class="{"is-base" if a["arm"] == BASE else ""}">'
            f'<td class="arm"><b>{esc(SRC[a["src"]])}</b><span>{esc(RR[a["rr"]])}</span></td>'
            f'<td class="plot"><div class="track"><span class="baseline" style="left:{x(base["hit5"]):.1f}%"></span>{whisk}'
            f'<span class="dot" style="left:{x(a["hit5"]):.1f}%"></span></div></td>'
            f'<td class="num strong">{a["hit5"]:.2f}</td><td class="num">{a["hit10"]:.2f}</td><td class="num">{a["mrr"]:.2f}</td>'
            f'{stale}<td class="num">{a["tok"]:,.0f}</td><td class="num">{fmt_ms(a["p50"])}</td>'
            f'<td class="num">{"" if a["arm"] == BASE else f"{a["b"]}/{a["c"]}"}</td>'
            f'<td class="num">{"" if a["arm"] == BASE else f"{a["p"]:.3f}"}</td><td>{verdict(a)}</td></tr>')
    stale_h = '<th class="num">Newer first</th>' if s == 'T' else ''
    ticks = ''.join(f'<span style="left:{x(t):.1f}%">{t:.1f}</span>' for t in (0.4, 0.6, 0.8, 1.0))
    return f'''<section class="set" id="set-{s.replace("+", "")}">
<div class="set-head"><h3>{esc(label)} <small>{st[0]["n"]} questions · set {esc(s)}</small></h3><p class="muted">{esc(blurb)}</p></div>
<div class="scroll"><table>
<thead><tr><th>Arm</th><th class="plot">hit@5 <span class="axis">{ticks}</span></th><th class="num">hit@5</th><th class="num">hit@10</th><th class="num">MRR</th>{stale_h}
<th class="num">Tokens to answer</th><th class="num">Latency p50</th><th class="num">Won/lost</th><th class="num">p</th><th>Verdict</th></tr></thead>
<tbody>{"".join(trs)}</tbody></table></div></section>'''


def steps():
    li = []
    for st in status['steps']:
        li.append(f'<li class="step {esc(st["state"])}"><span class="state">{esc(st["state"])}</span><div><b>{esc(st["name"])}</b>'
                  f'<span>{esc(st.get("note", ""))}</span></div></li>')
    return ''.join(li)


def asks():
    return ''.join(f'<li><b>{esc(a["card"])}</b> {esc(a["text"])}</li>' for a in status.get('owner_asks', []))


page = f'''<title>KB Search Bake-off</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Familjen+Grotesk:wght@500;700&family=Atkinson+Hyperlegible:wght@400;700&family=JetBrains+Mono:wght@400;600&display=swap">
<style>
/* Layout: one reading column; status strip, then a ranked table per question set, each row a dot-and-whisker against the baseline line. */
:root {{
  --bg: #f6f7fa; --surface: #ffffff; --ink: #161b2e; --muted: #5d6478; --line: #dde1ea;
  --accent: #2b45c9; --accent-soft: #e4e8fb; --win: #12805c; --win-soft: #dcf2e9; --loss: #b4332d; --loss-soft: #f8e1df;
  --lean: #8a6400; --lean-soft: #f6ecd2;
  --display: "Familjen Grotesk", "Helvetica Neue", Arial, sans-serif;
  --body: "Atkinson Hyperlegible", "Segoe UI", Arial, sans-serif;
  --mono: "JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, monospace;
}}
@media (prefers-color-scheme: dark) {{ :root:not([data-theme="light"]) {{
  --bg: #0f1220; --surface: #171b2c; --ink: #e8ebf5; --muted: #9aa1b8; --line: #2a3047;
  --accent: #8fa2ff; --accent-soft: #232a4d; --win: #4fd1a1; --win-soft: #12332a; --loss: #ff8a80; --loss-soft: #3a1d1c;
  --lean: #f0c560; --lean-soft: #352b12; color-scheme: dark; }} }}
:root[data-theme="dark"] {{
  --bg: #0f1220; --surface: #171b2c; --ink: #e8ebf5; --muted: #9aa1b8; --line: #2a3047;
  --accent: #8fa2ff; --accent-soft: #232a4d; --win: #4fd1a1; --win-soft: #12332a; --loss: #ff8a80; --loss-soft: #3a1d1c;
  --lean: #f0c560; --lean-soft: #352b12; color-scheme: dark; }}
body {{ background: var(--bg); color: var(--ink); font-family: var(--body); font-size: 15px; line-height: 1.55; }}
.wrap {{ max-width: 1120px; margin: 0 auto; padding-block: 28px 64px; padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)); display: grid; gap: 28px; }}
h1, h2, h3 {{ font-family: var(--display); text-wrap: balance; margin: 0; letter-spacing: -0.01em; }}
h1 {{ font-size: clamp(28px, 4vw, 40px); font-weight: 700; }}
h2 {{ font-size: 20px; }}
h3 {{ font-size: 18px; }}
h3 small {{ font-family: var(--mono); font-size: 12px; color: var(--muted); font-weight: 400; margin-left: 8px; }}
p {{ margin: 0; max-width: 70ch; }}
.muted {{ color: var(--muted); }}
.eyebrow {{ font-family: var(--mono); font-size: 12px; letter-spacing: .08em; text-transform: uppercase; color: var(--accent); }}
header {{ display: grid; gap: 10px; }}
.updated {{ font-family: var(--mono); font-size: 12px; color: var(--muted); }}
.answer {{ background: var(--surface); border: 1px solid var(--line); border-left: 4px solid var(--accent); border-radius: 6px; padding: 18px 20px; display: grid; gap: 8px; }}
.answer p {{ font-size: 16px; }}
.grid2 {{ display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); gap: 20px; }}
@media (max-width: 820px) {{ .grid2 {{ grid-template-columns: 1fr; }} }}
.panel {{ display: grid; gap: 10px; align-content: start; min-width: 0; }}
ol.steps, ul.asks {{ list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }}
.step {{ display: grid; grid-template-columns: 84px minmax(0, 1fr); gap: 10px; align-items: baseline; }}
.step div {{ display: grid; }}
.step div span {{ color: var(--muted); font-size: 14px; }}
.state {{ font-family: var(--mono); font-size: 11px; text-transform: uppercase; letter-spacing: .06em; padding: 2px 6px; border-radius: 4px; text-align: center; background: var(--accent-soft); color: var(--accent); }}
.step.done .state {{ background: var(--win-soft); color: var(--win); }}
.step.waiting .state {{ background: var(--lean-soft); color: var(--lean); }}
.step.running .state {{ background: var(--accent-soft); color: var(--accent); }}
ul.asks li {{ font-size: 14px; }}
ul.asks b {{ font-family: var(--mono); font-size: 12px; margin-right: 6px; }}
.set {{ display: grid; gap: 10px; }}
.set-head {{ display: grid; gap: 4px; }}
.scroll {{ overflow-x: auto; background: var(--surface); border: 1px solid var(--line); border-radius: 6px; }}
table {{ border-collapse: collapse; width: 100%; min-width: 900px; font-size: 14px; }}
th, td {{ padding: 8px 10px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: middle; }}
th {{ font-weight: 700; font-size: 12px; color: var(--muted); white-space: nowrap; }}
tbody tr:last-child td {{ border-bottom: 0; }}
tr.is-base td {{ background: var(--accent-soft); }}
td.arm {{ display: grid; min-width: 210px; }}
td.arm span {{ color: var(--muted); font-size: 13px; }}
.num {{ text-align: right; font-family: var(--mono); font-variant-numeric: tabular-nums; white-space: nowrap; }}
.strong {{ font-weight: 600; }}
th.plot, td.plot {{ width: 220px; }}
.axis {{ position: relative; display: block; height: 14px; margin-top: 2px; }}
.axis span {{ position: absolute; transform: translateX(-50%); font-family: var(--mono); font-size: 10px; font-weight: 400; }}
.track {{ position: relative; height: 14px; background: linear-gradient(var(--line), var(--line)) center / 100% 1px no-repeat; }}
.baseline {{ position: absolute; top: -3px; bottom: -3px; width: 2px; background: var(--muted); opacity: .6; }}
.ci {{ position: absolute; top: 5px; height: 4px; border-radius: 2px; background: var(--accent); opacity: .3; }}
.dot {{ position: absolute; top: 2px; width: 10px; height: 10px; margin-left: -5px; border-radius: 50%; background: var(--accent); }}
.pill {{ font-size: 12px; padding: 2px 8px; border-radius: 999px; white-space: nowrap; }}
.pill.win {{ background: var(--win-soft); color: var(--win); font-weight: 700; }}
.pill.loss {{ background: var(--loss-soft); color: var(--loss); }}
.pill.lean {{ background: var(--lean-soft); color: var(--lean); }}
.pill.tie, .pill.base {{ background: var(--line); color: var(--muted); }}
.notes {{ display: grid; gap: 8px; }}
.notes li {{ max-width: 80ch; }}
code {{ font-family: var(--mono); font-size: 13px; }}
</style>
<div class="wrap">
<header>
  <span class="eyebrow">Knowledge base · search upgrade test</span>
  <h1>Is anything beating today's KB search?</h1>
  <span class="updated">Updated {esc(status["updated"])}</span>
</header>
<div class="answer"><h2>{esc(status["headline"])}</h2><p>{esc(status["summary"])}</p></div>
<div class="grid2">
  <div class="panel"><h2>Progress</h2><ol class="steps">{steps()}</ol></div>
  <div class="panel"><h2>Waiting on you</h2><ul class="asks">{asks()}</ul></div>
</div>
{"".join(table(s, l, b) for s, l, b in SETS)}
<section class="notes"><h2>How to read this</h2><ul>
<li><b>hit@5</b>: share of questions where the right note is in the first 5 results. The dot is the arm's score; the grey line is today's search; the blue bar is the 95% range of the difference from it.</li>
<li><b>Won/lost</b>: questions this arm got right and the baseline missed, and the reverse. <b>p</b> is an exact McNemar test on those. "Beats baseline" needs the whole range above zero and p under 0.05.</li>
<li><b>Tokens to answer</b>: how much an agent reads, top down, until it reaches the right note (all 10 if it never does).</li>
<li>All of these are <b>dev-set</b> numbers. The winner is confirmed once on a held-out half nobody has looked at, and only then built into the KB.</li>
{"".join(f"<li>{esc(n)}</li>" for n in status.get("notes", []))}
</ul></section>
</div>'''
open(out_path, 'w').write(page)
print(f'wrote {out_path}: {len(rows)} rows')
