# Stage 1: Build
FROM node:22-alpine AS builder
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig*.json nest-cli.json ./
COPY src ./src
RUN npm run build

# Stage 2: Production runtime
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev && npm install tsx

COPY --from=builder /app/dist ./dist
COPY public ./public
COPY src/database/migrations ./dist/database/migrations
COPY src/database/migrate.ts ./src/database/migrate.ts

EXPOSE 3000

CMD ["sh", "-c", "npx tsx src/database/migrate.ts && node dist/main"]
