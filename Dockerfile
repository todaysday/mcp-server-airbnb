# Multi-stage packaging adapted from danielk-am/mcp-server-airbnb 1157202.
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/LICENSE /app/THIRD_PARTY_NOTICES.md /app/UPSTREAM.md ./
USER node

# Preserve stdio for docker run -i. docker-compose.yml explicitly opts into HTTP.
CMD ["node", "dist/index.js"]
