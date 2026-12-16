# Build stage
FROM node:20-slim AS builder

# Create app directory
WORKDIR /usr/src/app

RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*

# Copy package files
COPY package*.json ./

# Copy prisma schema and config before npm ci so postinstall (prisma generate) can find them
COPY prisma ./prisma
COPY prisma.config.ts ./

# Dummy DATABASE_URL for prisma generate (real URL provided at runtime)
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"

# Install dependencies
RUN npm ci

# Copy source code
COPY . .

# Build TypeScript code
RUN npm run build

# Production stage
FROM node:20-slim

# Create app directory
WORKDIR /usr/src/app

# Create a non-root user
RUN apt-get update && apt-get install -y --no-install-recommends dumb-init openssl fonts-dejavu-core ffmpeg python3-pil python3-scipy && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/* && \
    groupadd -r nodejs && \
    useradd -r -g nodejs -s /bin/bash -d /home/nodejs nodejs && \
    mkdir -p /home/nodejs && \
    chown -R nodejs:nodejs /home/nodejs

# Set default environment variables
ENV NODE_ENV=production \
    PUBG_SHARD="steam" \
    HEALTH_FILE_PATH="/tmp/pubg-tracker-bot-health.json"

# Copy package files
COPY package*.json ./

# Install only production dependencies
RUN npm ci --only=production --ignore-scripts

# Copy built files from builder stage
COPY --from=builder /usr/src/app/dist ./dist
COPY assets/maps ./assets/maps
COPY scripts/render-replay.py ./scripts/render-replay.py

# Copy prisma schema, config, and migrations for migrate deploy
COPY --from=builder /usr/src/app/prisma ./prisma
COPY --from=builder /usr/src/app/prisma.config.ts ./

# Copy prisma CLI from builder for migrate deploy
COPY --from=builder /usr/src/app/node_modules/prisma ./node_modules/prisma
COPY --from=builder /usr/src/app/node_modules/@prisma ./node_modules/@prisma

# Set user
USER nodejs

# Health check - verify bot health status snapshot
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
    CMD node dist/src/healthcheck.js

# Use dumb-init as entrypoint to handle signals properly
ENTRYPOINT ["/usr/bin/dumb-init", "--"]

# Run migrations then start the bot
CMD npx prisma migrate deploy && node dist/src/index.js
