# Optional Agentic Workspace (docker compose --profile ui). Serves the built UI and proxies /api to the API service.
FROM node:24-alpine
WORKDIR /app
RUN chown node /app
USER node
COPY --chown=node package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY --chown=node . .
RUN npm run build
# The page labels every result with how its server was started; this image always fronts the configured service.
ENV WORKSPACE_MODE=servicio
EXPOSE 5180
CMD ["node", "node_modules/vite/bin/vite.js", "preview"]
