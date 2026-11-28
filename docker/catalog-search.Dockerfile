# cdc-search: a search-only instance of this KB's engine over a media catalog (bin/catalog-search.js).
# Build from a pinned commit of this repo: docker build -f docker/catalog-search.Dockerfile -t cdc-search:<sha> .
# The image holds the code and both MiniLM models (fetched at build time; nothing is fetched at run time).
# No vault, no notes database, no MCP, no dashboard: only CDC_SEARCH_DB (a volume) is written.
FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src/catalog ./src/catalog
COPY src/embeddings/embed.js src/embeddings/rerank.js src/embeddings/fuse.js ./src/embeddings/
COPY bin/catalog-search.js ./bin/catalog-search.js
RUN node --input-type=module -e "const e = await import('/app/src/embeddings/embed.js'); await e.generateEmbedding('build'); \
  const r = await import('/app/src/embeddings/rerank.js'); await r.scorePairs('minilm-l6', 'build', ['build']);" \
  && chown -R node:node /app/node_modules/@huggingface/transformers/.cache
# A new volume takes its owner from this directory; without it Docker makes /data root's and SQLite can't open.
RUN mkdir -p /data && chown node:node /data
ENV NODE_ENV=production CDC_SEARCH_PORT=3840 CDC_SEARCH_DB=/data/catalog.db
USER node
EXPOSE 3840
CMD ["node", "bin/catalog-search.js"]
