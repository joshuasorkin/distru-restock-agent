# Public demo: web page + hosted MCP endpoint, LLM steps replayed (no API key needed).
FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY tsconfig.json ./
COPY src ./src
COPY fixtures ./fixtures
USER node
ENV PORT=8080 LLM_MODE=replay DISTRU_MODE=fixture
EXPOSE 8080
CMD ["node", "--import", "tsx", "src/web/server.ts"]
