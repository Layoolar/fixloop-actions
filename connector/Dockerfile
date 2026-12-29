# Fixloop database connector. Build from the repo root:
#   docker build -f connector/Dockerfile -t fixloop-connector .
FROM node:22-alpine
WORKDIR /app
COPY dist/connector.mjs ./connector.mjs
ENV NODE_ENV=production PORT=8080
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/health || exit 1
CMD ["node", "connector.mjs"]
