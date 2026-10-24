#!/bin/bash
# Score cached candidate pools with each reranker, one memory-capped process per reranker (MemoryMax=4G),
# then measure real 30-doc rerank latency. Usage: eval/retrieval/score-capped.sh <split> [rerankers...]
set -u
SPLIT=$1; shift
RERANKERS=${*:-minilm-l6 bge-base mxbai-base bge-v2-m3}
G="$(cd "$(dirname "$0")" && pwd)/grid2.mjs"
run() {
  sudo systemd-run --quiet --scope -p MemoryMax="${MEM:-4G}" -p MemorySwapMax=0 --uid="$(id -u)" --gid="$(id -g)" \
    env HOME="$HOME" PATH="$PATH" nice -n 10 node "$G" "$@" ${BATCH:+--batch "$BATCH"}
}
for rr in $RERANKERS; do
  echo "== score $rr $SPLIT $(date -u +%H:%M:%S)"; run score --reranker "$rr" --split "$SPLIT"; echo "== exit $? $(date -u +%H:%M:%S)"
  if [ "$SPLIT" = dev ]; then run latency --reranker "$rr"; fi
done
echo "== all done $(date -u +%H:%M:%S)"
