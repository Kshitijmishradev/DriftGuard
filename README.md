# DriftGuard

Docs-to-agent sync engine: detects when API documentation has silently
gone stale relative to the code/spec it describes, flags it on the pull
request, and serves an always-current view of the docs to AI agents over
MCP (Model Context Protocol).

Built specifically on the stack listed in Mintlify's backend job posting
— TypeScript, Node.js, Express, PostgreSQL, MongoDB — as a portfolio
project for backend / forward-deployed-engineer roles in the docs & AI
infra space. Full project plan and rationale: see `PROJECT_PLAN.md` (or
the plan doc that was generated alongside this repo).

## Why two databases

- **PostgreSQL** — relational state: users, GitHub installations, repos,
  API endpoints, doc pages, drift events, API keys. Anything that needs
  foreign keys, joins, or transactional writes.
- **MongoDB** — large, schema-flexible, versioned blobs: raw doc content
  and raw OpenAPI spec snapshots, one per commit. Postgres holds a
  pointer (`mongo_snapshot_id`) to the relevant Mongo document.

This isn't arbitrary — it mirrors how a real docs platform (Mintlify
included) tends to split relational metadata from large content blobs.

## Architecture

```
GitHub push/PR → Ingestion Service (Express + Octokit)
                     │
       ┌─────────────┼─────────────┐
       ▼                           ▼
   PostgreSQL                   MongoDB
 (repos, endpoints,         (raw doc/spec
  drift_events)              snapshots)
       │                           │
       └─────────────┬─────────────┘
                      ▼
         Drift Detection Worker (BullMQ)
        structural diff + Claude semantic check
                      │
       ┌──────────────┼───────────────┐
       ▼               ▼               ▼
   REST API       MCP Server      GitHub PR Bot
  (Express)     (tools + RAG)    (comments/fixes)
```

## Local development

Requires Docker (for Postgres/Mongo/Redis) and Node 20+.

```bash
cp .env.example .env          # fill in GitHub App + Anthropic keys once you have them
docker compose up -d          # postgres (with pgvector), mongo, redis
npm install
npm run migrate               # applies src/db/migrations/*.sql
npm run dev                   # starts the API on :4000
```

Check it's alive:

```bash
curl localhost:4000/health
```

> **Note on `pgvector`:** `001_init.sql` runs `CREATE EXTENSION vector`,
> which requires a superuser role. The official `postgres` Docker image
> grants superuser to `POSTGRES_USER` by default, so local dev via
> `docker compose` just works. On managed Postgres (Supabase, Neon,
> Railway, RDS) your app's role usually isn't superuser — enable the
> `vector` extension once via the provider's dashboard/CLI before
> running migrations, or the migration will fail with `permission
> denied to create extension "vector"`. Verified this failure mode
> locally while scaffolding — it's a real gotcha, not a hypothetical.

## Setting up the GitHub App (needed from Phase 1 onward)

1. Go to <https://github.com/settings/apps/new>.
2. **Webhook URL**: point it at `https://<your-tunnel-or-deploy-url>/webhooks/github`
   (use `ngrok http 4000` or similar for local dev).
3. **Webhook secret**: generate one, put it in `GITHUB_WEBHOOK_SECRET`.
4. **Permissions**: Repository contents (read), Pull requests (read &
   write), Metadata (read).
5. **Subscribe to events**: `push`, `pull_request`.
6. Generate a private key, save it as `github-app-private-key.pem` in the
   repo root (gitignored), and point `GITHUB_APP_PRIVATE_KEY_PATH` at it.
7. Note the **App ID** and **Client ID/Secret** into `.env`.
8. Install the app on a test repo of yours (ideally one with an
   `openapi.yaml` and a `docs/` folder) to start generating real events.
9. Subscribe to `installation`, `installation_repositories`, `push`, and
   `pull_request` — those are the four events Phase 1 handles (see
   `src/config/github.ts` for the exact wiring).

## Phase 1: ingestion pipeline

What happens when GitHub sends a webhook:

1. **`routes/githubWebhook.ts`** verifies the HMAC signature against
   `GITHUB_WEBHOOK_SECRET` (via `@octokit/webhooks`'s `verifyAndReceive`)
   and hands the parsed event to **`services/ingestion.ts`**.
2. `ingestion.ts` maps GitHub's installation/repo objects onto our own
   `installations` / `repos` rows (finding-or-creating defensively, since
   webhook delivery order isn't guaranteed).
3. On a `push` to the default branch, or a `pull_request` opened/updated,
   it calls **`services/scan.ts`** with an installation-scoped Octokit
   client and the relevant commit SHA.
4. `scan.ts` is the one place that touches both GitHub and both
   databases for a single scan:
   - Resolves (or auto-detects, on first scan) the repo's OpenAPI spec
     path, parses it (`services/openapiParser.ts`), and upserts one row
     per endpoint into `api_endpoints` — content-hashed so unchanged
     endpoints are cheap no-ops on every re-scan.
   - Walks the repo's git tree for files matching `docs_glob`, hashes
     each one, and upserts `doc_pages` — skipping the Mongo write
     entirely when content hasn't changed.
   - Marks endpoints that disappeared from the spec as `is_deprecated`
     instead of silently dropping them.
   - Enqueues a `drift-check` BullMQ job (`jobs/queue.ts`) for the Phase
     2 worker to pick up.

**Verified, not just typechecked:** `scripts/smoke-repositories.ts` runs
the full repository layer (installation → repo → endpoint upsert →
deprecation-on-disappearance → doc-page change detection) against a real
local Postgres — `npm run smoke:db`. `src/routes/githubWebhook.signature.test.ts`
exercises the actual HMAC sign/verify path `@octokit/webhooks` uses,
independent of the GitHub App wiring, so the webhook route's contract is
covered without needing a live GitHub App or database.

## Project status

- [x] Phase 0 — scaffold (Express+TS, Postgres+Mongo, Redis/BullMQ, CI)
- [x] Phase 1 — GitHub App ingestion (webhooks → OpenAPI + doc scan → Postgres/Mongo)
- [ ] Phase 2 — drift detection worker (structural + LLM semantic diff)
- [ ] Phase 3 — MCP server (tools + RAG search over docs)
- [ ] Phase 4 — REST API + auth
- [ ] Phase 5 — GitHub PR bot
- [ ] Phase 6 — case study against real repos
- [ ] Phase 7 — interview packaging

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start the API with hot reload |
| `npm run worker:dev` | Start the BullMQ drift-detection worker (Phase 2+) |
| `npm run migrate` | Apply Postgres migrations |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint` | ESLint over `src/` |
| `npm test` | Vitest |
