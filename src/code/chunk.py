"""Split source files into searchable chunks. stdlib only; called by src/code/indexer.js.

stdin:  JSON list of {"path": "<repo>/<relpath>", "text": "<file text>"}
stdout: JSON list of {"path", "symbol", "start", "end", "text"} (1-based inclusive line numbers)

.py files are split by top-level def/class (python ast); big classes also get one chunk per method.
Other files are split at function-like boundaries, then into windows of at most WINDOW lines.
"""
import ast
import json
import re
import sys

WINDOW = 80
MAX_CHUNK = 120
MIN_CHUNK = 8

BOUNDARY = re.compile(
    r"^\s*(export\s+)?(default\s+)?(async\s+)?(function\b|class\b)"   # function / class declarations
    r"|^\s*(export\s+)?(const|let|var)\s+\w+\s*=\s*(async\s*)?(\(|function\b|\w+\s*=>)"  # arrow / function exprs
    r"|^\s*(router|app)\.(get|post|put|patch|delete|use)\("          # express routes
    r"|^\s*[A-Za-z_][\w-]*\s*\(\)\s*\{"                             # shell functions
    r"|^\s*(it|describe|test)\(",                                    # test blocks
)


NAME = re.compile(r"(function|class|const|let|var)\s+([\w$]+)|([A-Za-z_][\w-]*)\s*\(\)\s*\{|(get|post|put|patch|delete|use)\(['\"]([^'\"]+)")


def windows(lines, start, end, symbol, path, out):
    """Emit [start, end] (1-based) as chunks no longer than MAX_CHUNK, cut into WINDOW-line pieces."""
    if end - start + 1 <= MAX_CHUNK:
        out.append({"path": path, "symbol": symbol, "start": start, "end": end, "text": "".join(lines[start - 1:end])})
        return
    s = start
    part = 1
    while s <= end:
        e = min(end, s + WINDOW - 1)
        out.append({"path": path, "symbol": f"{symbol} (part {part})", "start": s, "end": e, "text": "".join(lines[s - 1:e])})
        s = e + 1
        part += 1


def chunk_python(path, text, lines, out):
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return False
    covered = []
    for node in tree.body:
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        start = min([node.lineno] + [d.lineno for d in getattr(node, "decorator_list", [])])
        end = node.end_lineno or node.lineno
        covered.append((start, end))
        if isinstance(node, ast.ClassDef) and end - start + 1 > MAX_CHUNK:
            first = node.body[0].lineno if node.body else end
            windows(lines, start, max(start, first - 1), f"class {node.name}", path, out)
            for sub in node.body:
                if isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    s = min([sub.lineno] + [d.lineno for d in sub.decorator_list])
                    windows(lines, s, sub.end_lineno or sub.lineno, f"{node.name}.{sub.name}", path, out)
        else:
            kind = "class" if isinstance(node, ast.ClassDef) else "def"
            windows(lines, start, end, f"{kind} {node.name}", path, out)
    # Module-level code outside any def/class (imports, constants, scripts), grouped into windows.
    free = [i for i in range(1, len(lines) + 1) if not any(a <= i <= b for a, b in covered)]
    run = []
    for i in free + [None]:
        if i is not None and (not run or i == run[-1] + 1):
            run.append(i)
            continue
        if run and any(lines[j - 1].strip() for j in run) and len(run) >= 3:
            windows(lines, run[0], run[-1], "module", path, out)
        run = [i] if i is not None else []
    return True


def chunk_generic(path, lines, out):
    marks = [i + 1 for i, line in enumerate(lines) if BOUNDARY.match(line)]
    if not marks or marks[0] != 1:
        marks = [1] + marks
    spans = []
    for k, s in enumerate(marks):
        e = (marks[k + 1] - 1) if k + 1 < len(marks) else len(lines)
        if e >= s:
            spans.append([s, e])
    merged = []
    for s, e in spans:  # fold tiny spans into the previous one
        if merged and (e - s + 1) < MIN_CHUNK and (e - merged[-1][0] + 1) <= MAX_CHUNK:
            merged[-1][1] = e
        else:
            merged.append([s, e])
    for s, e in merged:
        names = []
        for i in range(s, e + 1):
            if not BOUNDARY.match(lines[i - 1]):
                continue
            m = NAME.search(lines[i - 1].strip())
            if m:
                names.append(m.group(2) or m.group(3) or f"{m.group(4)} {m.group(5)}")
        symbol = ", ".join(dict.fromkeys(names)) if names else ("top" if s == 1 else f"lines {s}-{e}")
        windows(lines, s, e, symbol[:120], path, out)


def main():
    files = json.load(sys.stdin)
    out = []
    for f in files:
        path, text = f["path"], f["text"]
        lines = text.splitlines(keepends=True)
        if not lines:
            continue
        if path.endswith(".py") and chunk_python(path, text, lines, out):
            continue
        chunk_generic(path, lines, out)
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
