#!/bin/bash
# Run the grid one reranker per process, each in a memory-capped systemd scope so an overrun kills
# only the eval, never production services sharing the box.
# Usage: eval/retrieval/run-capped.sh <out.jsonl> <sources> <split> [rerankers...]
set -u
OUT=$1; SOURCES=$2; SPLIT=$3; shift 3
RERANKERS=${*:-none minilm-l6 bge-base mxbai-base bge-v2-m3}
REPO=$(cd "$(dirname "$0")/../.." && pwd)
for rr in $RERANKERS; do
  echo "== $rr $(date -u +%H:%M:%S)"
  sudo systemd-run --quiet --scope -p MemoryMax=4G -p MemorySwapMax=0 --uid="$(id -u)" --gid="$(id -g)" \
    env HOME="$HOME" PATH="$PATH" nice -n 10 node "$REPO/eval/retrieval/run-grid.mjs" \
    --sources "$SOURCES" --rerankers "$rr" --sets R,S,T --split "$SPLIT" --out "$OUT"
  echo "== $rr exit $? $(date -u +%H:%M:%S)"
done
