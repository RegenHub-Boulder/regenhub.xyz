FROM node:22-alpine AS base
# Pinned to match local pnpm + lockfile version (lockfileVersion 9.0).
# pnpm 11 refuses to use a v10-generated lockfile with --frozen-lockfile.
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate

# --- deps ---
FROM base AS deps
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY apps/web/package.json ./apps/web/
COPY packages/shared/package.json ./packages/shared/
RUN pnpm install --frozen-lockfile --filter web --filter @regenhub/shared

# --- build ---
FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/web/node_modules ./apps/web/node_modules
COPY --from=deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY packages/shared ./packages/shared
COPY apps/web ./apps/web
COPY package.json pnpm-workspace.yaml ./
# Build shared package first (node_modules/@regenhub/shared is a symlink to
# packages/shared, so building here makes dist/ available to web automatically)
WORKDIR /app/packages/shared
RUN pnpm build
# Build web
WORKDIR /app/apps/web
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build

# --- runner ---
FROM base AS runner
WORKDIR /app/apps/web
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# curl is used by Coolify scheduled tasks to hit the cron endpoints
# from inside the container — alpine base image doesn't include it.
RUN apk add --no-cache curl

RUN addgroup --system --gid 1001 nodejs && \
    adduser  --system --uid  1001 nextjs

COPY --from=builder /app/apps/web/.next/standalone ./
COPY --from=builder /app/apps/web/.next/static     ./apps/web/.next/static
COPY --from=builder /app/apps/web/public           ./apps/web/public

# The SQL migrations ship with the app so the deploy runner and the MCP can apply
# them (lib/migrations.ts). Lands at /app/apps/web/supabase/migrations — the
# standalone server.js chdir()s into the double-nested /app/apps/web/apps/web,
# so resolveMigrationsDir() tries both cwd/supabase/migrations and
# cwd/../../supabase/migrations and finds it either way. MIGRATIONS_DIR overrides.
COPY supabase/migrations ./supabase/migrations

# The deploy runner: Coolify's post-deployment command runs it in this container
# after each deploy and it applies every pending migration (scripts/migrate.mts).
# It imports lib/migrations.ts itself (Node strips the types), so the runner and
# the MCP's run_migration share one implementation. The standalone output keeps
# `pg` only under .pnpm (the server reaches it through a hashed alias), so link
# it where a plain `import("pg")` finds it, and fail the build if it can't.
COPY apps/web/scripts/migrate.mts ./scripts/migrate.mts
COPY apps/web/src/lib/migrations.ts ./src/lib/migrations.ts
RUN PG="$(ls -d node_modules/.pnpm/pg@*/node_modules/pg | head -n 1)" && test -n "$PG" && \
    ln -s "${PG#node_modules/}" node_modules/pg && \
    cd src/lib && node --input-type=module -e "await import('pg')"

# server.js runs from /app/apps/web/apps/web. Keep the entire build root-owned
# and non-writable, including directory entries, so nextjs cannot replace JS.
# Only Next's cache directory (e.g. image optimization) is writable; ISR and
# fetch regeneration stay in memory via experimental.isrFlushToDisk: false.
RUN chmod -R a-w /app && \
    mkdir -p /app/apps/web/apps/web/.next/cache && \
    chown -R 1001:1001 /app/apps/web/apps/web/.next/cache && \
    chmod -R u+rwX /app/apps/web/apps/web/.next/cache

USER nextjs
EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"
CMD ["node", "apps/web/server.js"]
