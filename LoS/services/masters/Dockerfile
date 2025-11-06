# services/masters/Dockerfile
FROM node:20-alpine AS build
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@9.0.0 --activate

# Copy workspace root files
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY shared ./shared
COPY services/masters ./services/masters

# Install and build entire workspace
RUN pnpm install
RUN pnpm -r build

# --- Runtime stage ---
FROM node:20-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production

# Copy built code and dependencies from build stage
COPY --from=build /app/services/masters/dist ./dist
COPY --from=build /app/services/masters/package.json ./
COPY --from=build /app/node_modules ./node_modules

EXPOSE 3004

USER node

CMD ["node", "dist/server.js"]
