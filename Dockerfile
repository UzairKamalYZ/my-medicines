FROM node:22-alpine
LABEL app=my-medicines
WORKDIR /app
# Claude Code (installed by npm below, for "Read the box with AI") needs these on Alpine
RUN apk add --no-cache libgcc libstdc++ ripgrep
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server.js sam.js ai.js purpose.js ./
COPY public ./public
# Starts as root only to take over /data, then runs as the user `node` (see server.js)
ENV PORT=3000 DATA_DIR=/data RUN_AS=node USE_BUILTIN_RIPGREP=0
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://localhost:3000/api/health || exit 1
CMD ["node", "server.js"]
