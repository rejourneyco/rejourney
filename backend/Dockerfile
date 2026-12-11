# syntax=docker/dockerfile:1.7
# Build a native addon against the same Debian release as the runtime.
FROM rust:1.95-bookworm AS replay-native
WORKDIR /native
COPY backend/native/Cargo.toml backend/native/Cargo.lock backend/native/build.rs ./
COPY backend/native/src ./src
RUN --mount=type=cache,target=/usr/local/cargo/registry cargo build --locked --release

# Stage 1: Build
FROM node:24-bookworm AS build

WORKDIR /app

ENV NPM_CONFIG_FETCH_RETRIES=5 \
    NPM_CONFIG_FETCH_RETRY_FACTOR=2 \
    NPM_CONFIG_FETCH_RETRY_MINTIMEOUT=20000 \
    NPM_CONFIG_FETCH_RETRY_MAXTIMEOUT=120000 \
    NPM_CONFIG_FETCH_TIMEOUT=300000 \
    NPM_CONFIG_AUDIT=false \
    NPM_CONFIG_FUND=false

# Copy root package files
COPY package.json package-lock.json ./

# Copy workspace package files (required for npm ci)
COPY backend/package.json backend/
COPY dashboard/web-ui/package.json dashboard/web-ui/
COPY packages/react-native/package.json packages/react-native/
COPY packages/browser/package.json packages/browser/
# Install all dependencies (from root). Retry the whole install because npm can
# still exit on transient registry ECONNRESETs after its internal fetch retries.
RUN --mount=type=cache,target=/root/.npm \
    for attempt in 1 2 3; do \
      npm ci --workspace backend --include-workspace-root=false --ignore-scripts && break; \
      status=$?; \
      if [ "$attempt" -eq 3 ]; then exit "$status"; fi; \
      echo "npm ci failed (attempt ${attempt}/3); retrying..."; \
      sleep $((attempt * 15)); \
    done

# Copy backend source
COPY backend/ backend/

# Build backend
WORKDIR /app/backend
RUN npm run build

# Stage 2: Production
FROM node:24-bookworm-slim

WORKDIR /app

ENV NPM_CONFIG_FETCH_RETRIES=5 \
    NPM_CONFIG_FETCH_RETRY_FACTOR=2 \
    NPM_CONFIG_FETCH_RETRY_MINTIMEOUT=20000 \
    NPM_CONFIG_FETCH_RETRY_MAXTIMEOUT=120000 \
    NPM_CONFIG_FETCH_TIMEOUT=300000 \
    NPM_CONFIG_AUDIT=false \
    NPM_CONFIG_FUND=false

# Note: The Node.js base image already includes a 'node' user (UID 1000)
# We will switch to it at the end for security

# Set production environment
ENV NODE_ENV=production

# Install CA certificates + mmdblookup (for GeoLite2-City MMDB lookups)
RUN apt-get update -y \
    && apt-get install -y --no-install-recommends ca-certificates mmdb-bin \
    && rm -rf /var/lib/apt/lists/*

# Copy root package files
COPY package.json package-lock.json ./

# Copy workspace package files
COPY backend/package.json backend/
COPY dashboard/web-ui/package.json dashboard/web-ui/
COPY packages/react-native/package.json packages/react-native/
COPY packages/browser/package.json packages/browser/

# Install production dependencies only (from root).
RUN --mount=type=cache,target=/root/.npm \
    for attempt in 1 2 3; do \
      npm ci --workspace backend --include-workspace-root=false --omit=dev --ignore-scripts && break; \
      status=$?; \
      if [ "$attempt" -eq 3 ]; then exit "$status"; fi; \
      echo "npm ci --omit=dev failed (attempt ${attempt}/3); retrying..."; \
      sleep $((attempt * 15)); \
    done

# Copy built code from build stage
COPY --chown=node:node --from=build /app/backend/dist backend/dist

# Native artifact and archive processing runs off the Node event loop.
COPY --from=replay-native --chown=node:node /native/target/release/librejourney_replay_native.so backend/native/replay_archive.node
RUN node -e 'const addon = require("./backend/native/replay_archive.node"); for (const name of ["extractScreenshotArchive", "summarizeBinaryScreenshotArchive", "inspectIngestJsonArtifact", "summarizeNetworkArtifact", "computeMobileAttentionTouchScores", "aggregatePositionedJourney", "buildResearchZip", "compressResearchGzip", "compressArtifactGzip", "gzipArtifactTar", "sampleResearchFeatureGrid", "decodeResearchJpegFeatureGrid"]) if (typeof addon[name] !== "function") throw new Error("Missing Rust binding: " + name)'

# Copy required package.json for runtime
COPY --chown=node:node backend/package.json backend/

# Expose port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3000/health', (r) => process.exit(r.statusCode === 200 ? 0 : 1))"

# Start server (run from backend directory to resolve paths correctly if needed, or adjust command)
# We stay in /app/backend to match likely expectation of CWD
WORKDIR /app/backend

# Switch to non-root user
USER node

CMD ["node", "dist/index.js"]
