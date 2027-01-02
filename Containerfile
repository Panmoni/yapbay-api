# Build stage
FROM node:22-alpine AS builder

# Install build dependencies and enable pnpm via corepack.
# The "packageManager" field in package.json pins the exact pnpm version.
RUN apk add --no-cache python3 make g++ && \
    corepack enable && \
    corepack prepare pnpm@10.33.0 --activate

WORKDIR /app

# Copy package files, lockfile, and .npmrc (honors strict-ssl,
# ignore-scripts, min-release-age, shamefully-hoist).
COPY package.json pnpm-lock.yaml .npmrc ./

# Install all dependencies (dev + prod). --frozen-lockfile refuses to
# modify the lockfile; fails the build if pnpm-lock.yaml is out of sync.
# Cache mount on the pnpm store: persists across podman builds so the
# ~946 tarballs are downloaded once per machine, not once per deploy.
# A rebuild after a lockfile-only change drops from ~6m to ~30s.
# `sharing=locked` serializes concurrent builds against the same cache.
RUN --mount=type=cache,target=/root/.local/share/pnpm/store,sharing=shared \
    pnpm install --frozen-lockfile --shamefully-hoist

# Copy source code (.dockerignore keeps .git, .env*, node_modules,
# tests and docs out of the build context)
COPY . .

# Git information comes in as build args, since .git is not in the build
# context. scripts/deploy-remote.sh passes both; a bare build records
# "unknown". Read at runtime by src/utils/versionUtils.ts.
ARG GIT_COMMIT_HASH=unknown
ARG GIT_BRANCH=unknown
RUN echo "${GIT_COMMIT_HASH}" > /tmp/git_commit_hash && \
    echo "${GIT_BRANCH}" > /tmp/git_branch

# Build the application
RUN pnpm build

# Production stage
FROM node:22-alpine

WORKDIR /app

# Enable pnpm via corepack (same version as builder)
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

# Copy package files, lockfile, and .npmrc
COPY package.json pnpm-lock.yaml .npmrc ./

# Install production dependencies only. Same cache mount as the builder
# stage — both stages share the pnpm store so prod-only resolution
# benefits from the dev install's already-fetched tarballs.
RUN --mount=type=cache,target=/root/.local/share/pnpm/store,sharing=shared \
    pnpm install --frozen-lockfile --shamefully-hoist --prod

# Drop the package managers once the install is done. Nothing in the running
# container calls npm or pnpm (it runs `node dist/server.js`; migrations run
# on the host), and their vendored dependencies carry fixable HIGH/CRITICAL
# CVEs that would hold the Trivy gate in .github/workflows/image-scan.yml red:
# the npm CLI bundled with the base image, and the pnpm release corepack
# cached under /root/.cache/node/corepack.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
        /root/.cache/node/corepack

# Copy built files from builder stage
COPY --from=builder /app/dist ./dist

# Copy git info files from builder stage (will be read at runtime if env vars not set)
COPY --from=builder /tmp/git_commit_hash /tmp/git_commit_hash
COPY --from=builder /tmp/git_branch /tmp/git_branch

# Take the Alpine package updates that the node:22-alpine base does not carry
# yet; a missing HIGH/CRITICAL security fix fails the Trivy gate in
# .github/workflows/image-scan.yml. Keep this below the COPY of
# git_commit_hash: that file changes with each commit, so a deploy of a new
# commit reruns the upgrade instead of reusing a cached layer.
RUN apk upgrade --no-cache

# Set environment variables
ENV NODE_ENV=production
ENV PORT=3011

# Expose API port
EXPOSE 3011

# Start the application
CMD ["node", "dist/server.js"]
