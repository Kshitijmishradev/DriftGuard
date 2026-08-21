#!/usr/bin/env bash
#
# Brings up the whole local stack in one terminal.
#
#   npm run dev:all
#
# Starts Postgres/Mongo/Redis via docker compose if they aren't already
# running, waits for them, applies migrations, then runs the API, the
# worker and the MCP server together. Ctrl-C stops all three.
#
# The Node services deliberately stay OUT of docker compose: tsx's watch
# mode gives an edit-to-reload loop that rebuilding an image cannot, and
# Ollama runs on the host, which a container would have to reach through
# host.docker.internal. Their logs are already prefixed — [boot], [mcp],
# [worker], [scan], [analyze], [drift] — so interleaving them in one
# terminal reads fine.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

bold=$'\033[1m'; dim=$'\033[90m'; green=$'\033[32m'; red=$'\033[31m'; off=$'\033[0m'

say() { printf "%s==>%s %s\n" "$bold" "$off" "$1"; }
ok()  { printf "  %s✓%s %s\n" "$green" "$off" "$1"; }
die() { printf "  %s✗%s %s\n" "$red" "$off" "$1"; exit 1; }

# ── 1. Config ────────────────────────────────────────────────────────
[ -f .env ] || die ".env not found — copy .env.example and fill it in"
set -a; . ./.env; set +a

for required in DATABASE_URL MONGODB_URI REDIS_URL API_KEY_SALT; do
  [ -n "${!required:-}" ] || die "$required is not set in .env"
done
[ "${#API_KEY_SALT}" -ge 32 ] || die "API_KEY_SALT must be at least 32 characters (it is ${#API_KEY_SALT})"
ok ".env looks complete"

# ── 2. Datastores ────────────────────────────────────────────────────
say "Datastores"
docker info >/dev/null 2>&1 || die "Docker isn't running — start Docker Desktop first"

# --wait blocks until every service reports healthy, which is why
# docker-compose.yml defines healthchecks. Without it the migration
# below races a Postgres that has started but isn't accepting
# connections yet.
docker compose up -d --wait 2>&1 | sed 's/^/  /' \
  || die "datastores failed to start — check 'docker compose logs'"
ok "postgres, mongo, redis are healthy"

# ── 3. Schema ────────────────────────────────────────────────────────
say "Migrations"
npx tsx src/db/migrate.ts | sed 's/^/  /'

# ── 4. Optional: the model backend ───────────────────────────────────
say "Model backend (LLM_PROVIDER=${LLM_PROVIDER:-anthropic})"
if [ "${LLM_PROVIDER:-anthropic}" = "ollama" ]; then
  if curl -sf --max-time 2 "${OLLAMA_BASE_URL:-http://localhost:11434}/api/tags" >/dev/null 2>&1; then
    ok "ollama reachable"
  else
    # Not fatal. Structural drift detection needs no model at all, and
    # the semantic layer degrades to "no verdict" rather than failing.
    printf "  %s! ollama unreachable — structural detection still works, semantic checks will be skipped%s\n" "$dim" "$off"
  fi
elif [ -z "${ANTHROPIC_API_KEY:-}" ]; then
  printf "  %s! LLM_PROVIDER=anthropic but ANTHROPIC_API_KEY is empty — semantic checks will silently return no verdict%s\n" "$dim" "$off"
else
  ok "anthropic configured (${ANTHROPIC_MODEL:-claude-sonnet-5})"
fi

# ── 5. Services ──────────────────────────────────────────────────────
pids=()
cleanup() {
  printf "\n%s==>%s stopping…\n" "$bold" "$off"
  for pid in "${pids[@]:-}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

say "Services"
# tsx is invoked directly rather than through `npm run`, so these pids
# are the watchers themselves. Killing an `npm run` wrapper leaves its
# child running and the port held.
npx tsx watch src/index.ts &        pids+=($!)
npx tsx watch src/jobs/worker.ts &  pids+=($!)
npx tsx watch src/mcp/server.ts &   pids+=($!)

sleep 2
cat <<EOF

  ${bold}API${off}         http://localhost:${PORT:-4000}        health: /health
  ${bold}MCP${off}         http://localhost:${MCP_PORT:-4100}/mcp
  ${bold}Webhook${off}     POST /webhooks/github  ${dim}(expose with: ngrok http ${PORT:-4000})${off}

  ${dim}Log prefixes: [boot] api · [mcp] mcp server · [worker] queues
                [scan] fetching · [analyze] pr preview · [drift] canonical check${off}

  Ctrl-C stops all three.

EOF

wait
