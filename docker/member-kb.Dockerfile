# cdc-cfjx: the CutDaCord member KB as the members' server runs it: the /v1 wrapper over per-member segments, and
# nothing else of this server (no MCP tools, no dashboard, no language model). Build from the repository root.
FROM node:22.22.1-alpine@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00
WORKDIR /app
COPY docker/member-kb/package.json docker/member-kb/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY bin/meta-kb.js bin/
COPY src/ src/
ENV NODE_ENV=production KB_META_ENABLED=1 KB_DIR=/data KB_META_HOST=0.0.0.0
USER node
EXPOSE 3939
CMD ["node", "bin/meta-kb.js"]
