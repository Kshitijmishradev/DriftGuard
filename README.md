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
GitHub push/PR
      │  webhook (HMAC-verified)
      ▼
Express route ──── verifies, resolves repo+owner, ENQUEUES, returns 202
      │            ~50ms — nothing slow happens in the request
      │  Redis / BullMQ
      ▼
┌─────────────────── Worker process ───────────────────┐
│                                                       │
│  repo-scan queue                drift-check queue     │
│  ───────────────                ─────────────────     │
│  push → canonical scan  ──────► structural diff       │
│    tree, blobs, spec,           + LLM semantic check  │
│    snapshots, embeddings                              │
│                                                       │
│  PR   → preview scan ─────────► same analysis,        │
│    reads only, persists           in memory only      │
│    NOTHING                            │               │
└───────────────────────────────────────┼───────────────┘
       │                    │           │
       ▼                    ▼           ▼
  PostgreSQL            MongoDB     GitHub PR bot
 repos, endpoints,     raw doc +    comment + commit
 doc_pages+vectors,      spec        status check
 drift_events,         snapshots
 users, api_keys
       │
       ├──────────────► REST API   (Express, API-key auth, per-user scoped)
       └──────────────► MCP Server (get_current_docs, search_docs,
                                    report_doc_issue — same API keys)
```

Two things in that diagram are load-bearing rather than incidental. The
webhook route does no content fetching at all, because GitHub closes the
delivery window after ten seconds and a real repo's doc tree takes longer
than that. And the PR path is *read-only by construction* — the schema has
one `doc_pages` row per file path with no notion of a branch, so a PR scan
that persisted anything would overwrite what the default branch says.

## Local development

Requires Docker (for Postgres/Mongo/Redis) and Node 20+.

```bash
cp .env.example .env          # fill in GitHub App + Anthropic keys once you have them
npm install
npm run dev:all               # everything, in one terminal
```

`dev:all` validates `.env`, brings up Postgres/Mongo/Redis and waits for
them to report healthy, applies migrations, checks whether your model
backend is reachable, then runs the API, the worker and the MCP server
together. Ctrl-C stops all three.

The Node services deliberately stay out of `docker compose`: `tsx`'s
watch mode gives an edit-to-reload loop that rebuilding an image cannot,
and Ollama runs on the host, which a container would have to reach
through `host.docker.internal`. Their logs are prefixed — `[boot]`,
`[mcp]`, `[worker]`, `[scan]`, `[analyze]`, `[drift]` — so one terminal
stays readable.

To run a piece on its own:

```bash
docker compose up -d --wait   # postgres (with pgvector), mongo, redis
npm run migrate               # applies src/db/migrations/*.sql
npm run dev                   # API on :4000
npm run worker:dev            # repo-scan + drift-check queues
npm run mcp:dev               # MCP server on :4100
```

To receive real webhooks you also need a public URL:

```bash
ngrok http 4000
```

Free ngrok accounts get one **static domain** — claim it at
[dashboard.ngrok.com/domains](https://dashboard.ngrok.com/domains) and run
`ngrok http 4000 --url your-name.ngrok-free.app`. Worth doing early:
without it the URL changes on every restart and the GitHub App's webhook
URL has to be edited each time.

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

## Setting up the GitHub App

Full walkthrough, including how to verify each step actually worked:
**[docs/github-app-setup.md](docs/github-app-setup.md)**.

The short version:

1. Create an app at <https://github.com/settings/apps/new>.
2. **Webhook URL**: `https://<your-tunnel-or-deploy-url>/webhooks/github`
   (`ngrok http 4000` for local dev).
3. **Webhook secret**: generate one into `GITHUB_WEBHOOK_SECRET`.
4. **Permissions** — all four are required, and the last one is easy to
   miss:
   - Repository contents: **read** (fetch the spec and doc pages)
   - Metadata: **read** (mandatory for any app)
   - Pull requests: **read & write** (post and edit the drift comment)
   - Commit statuses: **write** (the `driftguard/docs` check — without
     this, Phase 5 posts its comment and then 403s on the status)
5. **Subscribe to events**: `installation`, `installation_repositories`,
   `push`, `pull_request` — the four `src/config/github.ts` wires up.
6. Generate a private key, save it as `github-app-private-key.pem` in the
   repo root (gitignored), point `GITHUB_APP_PRIVATE_KEY_PATH` at it.
7. Put the **App ID** and **Client ID/Secret** in `.env`.
8. Install it on a test repo that has an `openapi.yaml` and a `docs/`
   folder.

## Choosing an LLM provider (needed from Phase 2 onward)

Set `LLM_PROVIDER` in `.env` to either:

- `anthropic` — real Claude API calls, tiny per-call cost (prompts are
  capped at ~8K characters). Good for spot-checking a handful of
  endpoints. Needs `ANTHROPIC_API_KEY`.
- `ollama` — fully local and free. Install from <https://ollama.com>,
  run `ollama pull llama3.1` once, then `ollama serve` (or the desktop
  app) needs to be running before the worker starts. Good for
  bulk/repeated runs — e.g. the Phase 6 case study, which checks every
  endpoint across a repo's whole history — without touching API credits.

Either way, if the provider isn't configured/reachable, the worker
doesn't crash — it logs a warning and skips just the semantic layer.
The structural check (undocumented endpoints) always runs regardless,
with no LLM dependency at all.

## Choosing an embeddings provider (needed from Phase 3 onward)

Anthropic doesn't offer a public embeddings API at all (they partner
with Voyage AI for that), so the MCP server's `search_docs` tool is
Ollama-only for now — same free/local reasoning as choosing Ollama for
bulk semantic drift checks above. `OLLAMA_EMBED_MODEL` defaults to
`nomic-embed-text` (768-dim); `ollama pull nomic-embed-text` once before
first use. If Ollama isn't reachable, embedding is skipped gracefully —
`get_current_docs` still works, `search_docs` just returns an explicit
"unavailable" message instead of results.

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

## Phase 2: drift detection worker

Runs as a separate process from the API (`npm run worker:dev`), listening
on the `drift-check` BullMQ queue that Phase 1's ingestion pipeline
enqueues into after every scan. Two layers, cheapest first:

1. **Structural** (`services/driftDetection.ts`, always runs, free): for
   every active endpoint, `services/docMatching.ts`'s
   `findReferencingDocPages` checks whether *any* doc page even mentions
   it — using a boundary-aware regex (not naive substring matching; see
   the test suite for why that distinction matters) so `/v1/users` and
   `/v1/users/{id}` aren't confused for each other. Zero matches →
   `breaking`-severity drift event, no LLM involved.
2. **Semantic** (only for endpoints that *are* documented, and only when
   something changed since the doc was last verified —
   `needsSemanticCheck`): sends the endpoint's exact spec fragment
   (pulled back out of the Mongo snapshot from Phase 1) plus the doc's
   content to `services/llm/checkSemanticDrift()`, which dispatches to
   either the Anthropic API or a local Ollama daemon depending on
   `LLM_PROVIDER` — see `.env.example`. A clean verdict stamps the doc
   page as verified; a stale one creates a drift event with the model's
   suggested fix.

Both layers dedupe against already-open drift events
(`hasOpenDriftEvent`) so re-scanning an unresolved issue on every
subsequent commit doesn't spam duplicate rows.

**Verified, not just typechecked:** `scripts/smoke-repositories.ts` now
also covers `drift_events` — creating one, the open-event dedup check,
and the doc-page verification stamp — against real Postgres.
`docMatching.test.ts` and `llm/*.test.ts` cover the pure decision logic
(boundary-aware matching, freshness checks, response parsing for both
providers) without needing a live LLM or database at all.

## Phase 3: MCP server

Everything through Phase 2 keeps DriftGuard's own database in sync with
reality in the background. This is the piece that actually serves that
always-current state to an AI agent at query time, over the [Model
Context Protocol](https://modelcontextprotocol.io) — the whole reason
this project mirrors Mintlify's "AI-native docs" pitch rather than just
being a linter.

Runs as its own process (`npm run mcp:dev`, listens on `MCP_PORT`,
default 4100), separate from the API and the worker for the same reason
the worker is separate: no reason for MCP request-handling to share a
process with webhook ingestion.

**Authentication (added in Phase 4.1).** A separate process is not a
separate security model: the MCP server requires the same
`Authorization: Bearer <key>` API key as the REST API, and threads the
authenticated user into every tool so results are scoped to that user's
own repos. Point an MCP client at it with that header. Stateless mode
helps here — a fresh `McpServer` is built per request for one caller and
thrown away, so there's no cross-request state that could leak one
user's context into another's. Uses the official
[`@modelcontextprotocol/sdk`](https://www.npmjs.com/package/@modelcontextprotocol/sdk)
in stateless mode — a fresh `McpServer` + `StreamableHTTPServerTransport`
per request, no session affinity, simplest thing that works for tools
with no server-initiated notifications.

Three tools, all scoped by `owner`/`repo` (the identifying info an agent
actually has, not our internal IDs):

1. **`get_current_docs`** — no `path` lists every doc page DriftGuard has
   scanned for a repo; with a `path`, returns that page's live content
   (pulled from the Mongo snapshot, same as the drift worker uses) plus
   any open drift warnings against it.
2. **`search_docs`** — semantic search for when the agent doesn't know
   the exact file path. Embeds the query with `services/embeddings.ts`
   (Ollama, see below) and ranks doc pages by cosine distance via
   pgvector's `<=>` operator (`repositories/docPages.ts`'s
   `searchDocPagesByEmbedding`). Embeddings themselves are computed once
   per doc page, only when its content actually changes, as part of
   `scan.ts`'s existing doc-page scan — best-effort and non-fatal, same
   as the rest of the pipeline degrades gracefully without Ollama.
3. **`report_doc_issue`** — the write-path counterpart: lets an agent
   flag a doc as wrong even when it followed the doc exactly and reality
   just didn't match (something DriftGuard's own automated structural/
   semantic checks might not catch, since they're checking against the
   spec, not against live behavior). Lands in the same `drift_events`
   table as automated findings, tagged with a distinct summary prefix,
   deduped so repeated reports on the same page don't pile up.

**Schema note:** `doc_pages.embedding` was originally sized
`vector(1536)` in the Phase 0 migration — a placeholder guess made
before any embedding model was chosen. Migration `002` resizes it to
`vector(768)` to match `nomic-embed-text`'s actual output dimension
(pgvector enforces the column's dimension exactly, so this has to run
before anything can be written to the column).

**Verified, not just typechecked:** `scripts/smoke-repositories.ts` now
also writes fabricated 768-dim vectors and asserts `searchDocPagesByEmbedding`
ranks the closer one first — proving the `pgvector`/`toSql` round-trip
and the `<=>` ordering against a real Postgres, independent of whether
Ollama is actually running. `services/embeddings.test.ts` covers the
Ollama HTTP contract (batch request shape, graceful-null on error/
unreachable) the same way `llm/ollamaProvider.test.ts` does for the chat
endpoint.

### Testing the MCP server end-to-end

None of the above proves the MCP server actually works over the wire —
tool *registration* succeeding isn't the same as request *handling*
working, and neither Mongo nor Ollama are exercised by any automated
test. Three ways to actually verify it, from most to least automated:

1. **`npm run smoke:mcp`** — the real thing. Seeds a fixture repo/
   endpoint/doc-page/drift-event through the repository layer, computes
   a *real* Ollama embedding (skips gracefully with a warning if Ollama
   isn't running — same as production), spawns the actual
   `src/mcp/server.ts` as a child process, then drives it with the real
   `@modelcontextprotocol/sdk` `Client` over `StreamableHTTPClientTransport`
   — the same transport a real AI agent would use. Exercises
   `tools/list`, all three tools (including the drift-warning surfacing
   in `get_current_docs` and the dedup in `report_doc_issue` on a second
   call), and one error path (unknown repo). Requires Postgres + Mongo
   running and migrated; Ollama is optional.
2. **[MCP Inspector](https://github.com/modelcontextprotocol/inspector)**
   — the official visual debugger: `npx @modelcontextprotocol/inspector`,
   then point it at `http://localhost:4100/mcp` (streamable-http
   transport, with an `Authorization: Bearer <key>` header) with the server running via `npm run mcp:dev`. Lets you
   call tools by hand and see the raw JSON-RPC traffic — good for poking
   at edge cases interactively rather than scripting them.
3. **Raw `curl`** — for a from-first-principles look at the protocol
   itself (MCP is just JSON-RPC 2.0 over HTTP). Because the server runs
   in *stateless* mode (a fresh `McpServer` per request, no session), it
   skips the usual "must call `initialize` first" requirement, so a bare
   tool call works directly:

   ```bash
   curl -s http://localhost:4100/mcp \
     -H "Content-Type: application/json" \
     -H "Accept: application/json, text/event-stream" \
     -H "Authorization: Bearer $DRIFTGUARD_API_KEY" \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_current_docs","arguments":{"owner":"your-org","repo":"your-repo"}}}'
   ```

   Drop the `Authorization` header and you should get a JSON-RPC 401 —
   that's the regression guard for the Phase 4.1 finding, and it's also
   asserted in both `src/mcp/server.test.ts` and `npm run smoke:mcp`.

## Trying it without a GitHub App

Repos normally arrive via webhooks, so a fresh install has no data and
every endpoint correctly returns an empty list. `npm run seed:demo`
creates a complete demo tenant instead — a user, an API key, an owned
installation, a repo whose OpenAPI spec is parsed by the real parser,
and doc pages stored as real Mongo snapshots — then runs the **actual**
`runDriftCheck()` over it, so the drift events are generated by the
real pipeline rather than fabricated.

The fixture is rigged to produce both kinds of drift: `POST /v1/widgets`
exists in the spec with no doc mentioning it (structural, no LLM
needed), and the docs for `GET /v1/widgets/{id}` contradict the spec
(semantic, needs an LLM provider). The script prints the API key and
ready-to-paste `curl` commands for both the REST API and the MCP server.

> This fixture immediately earned its keep: it exposed that
> `findReferencingDocPages` matched on **path only**, so `POST /v1/widgets`
> counted as documented merely because a doc mentioned `GET /v1/widgets`.
> Adding a method to an existing path — one of the most common real drift
> cases — was silently undetectable. The matcher is now method-aware (see
> `services/docMatching.ts`), while still counting method-agnostic prose
> for any method.

## Phase 4: REST API + auth

The dashboard-facing (and general programmatic-access) counterpart to
the MCP server: plain REST/JSON over `/api/*`, for anything that isn't
an AI agent talking MCP — a future web dashboard, `curl`, CI scripts.

**Auth.** Every `/api/*` route sits behind `requireApiKey`
(`middleware/auth.ts`): `Authorization: Bearer <key>`. Keys are
high-entropy random tokens (`dg_live_` + 192 bits from `randomBytes(24)`),
hashed with HMAC-SHA256 keyed by `API_KEY_SALT` before being stored — see
the comment in `lib/apiKey.ts` for why that's the right primitive here
and not bcrypt/argon2 (those slow-hash *low-entropy passwords*; a random
token has nothing worth slow-hashing against, and what actually matters
is that a leaked `api_keys` table can't be turned back into working
credentials). The plaintext is only ever returned once, at creation.

`API_KEY_SALT` is **required, minimum 32 chars, and has no default** —
deliberately the one env var that fails fast. A default would mean a
deploy that forgot to set it silently keys every credential with a
string published in this repo, destroying the exact property the keyed
hash exists to provide.

**Authorization, not just authentication.** Having *a* valid key isn't
enough: every query is scoped to the calling user at the SQL level,
joining `repos -> installations.installed_by_user_id`. That ownership
link is recorded automatically from the installation webhook's `sender`
— GitHub tells us who clicked "Install" (`services/ingestion.ts`).
`repositories/repos.ts` deliberately exposes *no* unscoped "list all
repos" function; the only unscoped reader is named `findRepoByIdInternal`
and exists for the webhook/worker paths, which run as the system rather
than as a user. A repo belonging to someone else returns 404, not 403,
so the API can't be used to probe what DriftGuard tracks for other people.

If an installation somehow has no owner (created before ownership
tracking, or a webhook whose sender didn't resolve), it's invisible to
every scoped query — `npm run link-installation` lists those and
attaches one to a user.

**Known scope boundary:** ownership is per-*installer*. A teammate in an
org installation does not inherit access, because that needs an explicit
memberships/teams model — a product decision, not a missing line of SQL.
Deferred deliberately, unlike the previous version of this section,
which claimed scoping needed OAuth first; it didn't, and
`installations.installed_by_user_id` had been in the schema since Phase 0.

**Bootstrapping your first key.** There's no GitHub OAuth login yet, and
`/api/api-keys` requires a key to call — a deliberate chicken-and-egg —
so the first key per person comes from a CLI script:

```bash
npm run create-api-key -- --username yourname --github-id <your GitHub user id> --name "local dev"
```

Pass the GitHub id GitHub actually knows you by, so the user matches the
`sender` on your real installation webhook. Without it the script warns
and uses a synthetic id, and you link the installation manually. From
there `POST /api/api-keys` mints more keys self-service.

**Endpoints:**

| Method | Path | What it does |
|---|---|---|
| GET | `/api/repos` | List *your* active repos |
| GET | `/api/repos/:id` | Repo detail + summary counts (active endpoints, doc pages, open drift events) |
| GET | `/api/drift-events?repoId=&status=` | List drift events for a repo you own, optionally filtered by status |
| PATCH | `/api/drift-events/:id` | Transition status: `acknowledged` \| `resolved` \| `ignored` |
| GET | `/api/api-keys` | List your own keys (never returns the hash, only the display prefix) |
| POST | `/api/api-keys` | Create a new key (`{"name": "..."}`) — returns the plaintext once |
| DELETE | `/api/api-keys/:id` | Revoke a key you own — 409 if it's the key you're currently using |

The MCP server (Phase 3) uses **the same keys and the same scoping** —
see that section.

**Verified three ways:**

1. `npm test` — 68 tests. `lib/apiKey.test.ts` covers hashing/entropy
   properties; route and middleware tests drive the *real* Express app
   (`buildApp()`, the exact thing `npm run dev` runs) via `supertest`
   with the repository layer mocked, covering every status code, the
   "never leak `key_hash`" contract, cross-user scoping arguments, and
   the malformed-id and JSON-404 paths, without needing a database.
2. **`npm run smoke:api`** — the same `buildApp()` with zero mocking,
   against real Postgres: auth rejection, case-insensitive scheme,
   listing, detail counts, a real PATCH re-queried to confirm it
   persisted, key lifecycle, and a **full multi-tenancy check** where a
   second user's key is denied list, detail, drift-read and drift-write
   on the first user's data.
3. Manually: `npm run create-api-key`, then a real request with that
   exact CLI-minted key — proving the whole chain (CLI → Postgres →
   HMAC → HTTP auth) works, not just each piece in isolation.

### Phase 4.1: what a code review turned up

Phase 4 shipped, then got adversarially reviewed. Twenty-one findings;
these are the ones worth knowing about, because most are mistakes with a
general lesson rather than typos.

- **The MCP server had no authentication at all.** Phase 4 put
  `requireApiKey` on `/api/*`, but `src/mcp/server.ts` is a *separate
  Express app* on another port — so the flagship surface, including the
  `report_doc_issue` **write**, was open to anyone who could reach it.
  Securing "the API" is not the same as securing the product. Both apps
  now share one `authenticateApiKey`, and `buildMcpApp()` is exported so
  that boundary is unit-tested (`src/mcp/server.test.ts`) rather than
  only reachable through the Mongo-dependent smoke test.
- **A comment claimed a constraint that didn't exist.** The old text
  said per-user scoping "requires linking installations to users via
  GitHub OAuth, which isn't built yet." The schema already had
  `installations.installed_by_user_id`, and `revokeApiKey` already
  scoped by `user_id` — so the codebase itself disproved its own excuse
  in two places. An interviewer reading the schema finds that in
  seconds. Fixed, and the remaining boundary is now stated as the
  product decision it actually is.
- **Dead code carrying a confidently wrong security comment.**
  `hashesMatch()` documented itself as constant-time comparison "for the
  hash lookup path" that "removes any dependence" on Postgres `=`. It
  was never called by anything but its own three tests — so it was
  unused code plus tests manufacturing the *appearance* of a security
  control. Deleted. Ditto `JWT_SECRET` (no JWTs anywhere in the repo).
  `req.apiKeyId` was also set-but-never-read; instead of deleting it,
  it now powers the self-lockout guard on `DELETE /api/api-keys/:id`.
- **Malformed path params returned 500, not 404.** `GET /api/repos/foo`
  reached Postgres, which threw `22P02 invalid uuid syntax` — neither an
  `HttpError` nor a `ZodError`, so it fell through to the generic 500
  branch. Any scanner or stale link manufactured fake server errors.
  Now guarded by `middleware/validate.ts`. Notably the *query* param was
  already validated with `z.string().uuid()`; only path params were
  missed — and the route tests didn't catch it because they mock the
  repository layer, where a bad UUID never gets rejected.
  - Then the fix had its *own* bug, caught immediately by a test: the
    first regex enforced RFC 4122 version/variant nibbles and so
    rejected the nil UUID, which Postgres accepts perfectly well. The
    guard's job is to match what the driver accepts, not to have
    opinions about UUID versions.
- **`resolveStaleDriftEvents` was never called by anything.** Which
  meant drift events never auto-closed — once flagged, an issue stayed
  open forever even after the docs were fixed, so the dashboard would
  fill with resolved-in-reality problems. It also resolved *every* open
  event for an endpoint despite a comment saying it only handled
  semantic ones, so a clean semantic verdict would have silently closed
  a genuine "undocumented endpoint". Now filtered by summary prefix and
  actually wired into both branches of `driftDetection.ts`.
- **`scripts/` was never type-checked.** `tsconfig.json` sets
  `rootDir: "src"` for a clean `dist/`, and `tsc --noEmit` inherited
  that `include` — so the smoke scripts this README cites as primary
  verification were outside the type-check boundary entirely. Adding
  `tsconfig.typecheck.json` immediately surfaced **seven** pre-existing
  type errors in `smoke-mcp.ts`.
- **Smoke scripts hung instead of failing.** They closed the pg pool
  only on the success path; `pg` keeps idle sockets referenced, so a
  failing run never drained the event loop — in CI that's a stuck job
  rather than a failed one. All now use `.finally()`.
- Also: `updateDriftEventStatus` did a read-then-write, so a row deleted
  between the two returned `200 {"driftEvent": null}` — now one
  ownership-scoped statement. `listDriftEventsForRepo` was missing its
  `<DriftEventRow>` generic and returned `any[]` straight into the HTTP
  response. `Bearer` matching was case-sensitive, contrary to RFC 7235.
  Unknown routes returned Express's HTML page, breaking the JSON
  contract. The synthetic GitHub id used a 32-bit string hash for a
  UNIQUE column, where a birthday collision would silently hand one
  person another's account.

**Still open, deliberately:** no pagination on list endpoints, no rate
limiting, no request IDs or structured logging, no API key expiry or
scopes, and the per-installer ownership boundary above. These are
tracked as real gaps rather than quietly omitted — pagination in
particular is worth knowing about, since the previous version of this
README claimed a comment "keeps the response bounded" when nothing in
the code enforced a bound.

**A bug Phase 4 itself caught:** `buildApp()` was split out of
`src/index.ts` so scripts/tests could reuse the Express app without
booting the whole process — but the file still unconditionally called
`main()` at the bottom, so merely *importing* it triggered a real
Mongo/Postgres connection and `process.exit(1)` on failure. Fixed with
an entrypoint guard (`process.argv[1] === fileURLToPath(import.meta.url)`);
`src/mcp/server.ts` now uses the same guard for the same reason.

## Phase 5: the GitHub PR bot

A dashboard nobody opens can't stop bad docs from merging, so drift has to
arrive where the decision is made. On `pull_request.opened` and
`.synchronize`, DriftGuard scans the PR's head commit, analyses it, and
posts back two things:

- **A comment** listing undocumented endpoints and docs that contradict the
  spec, with the model's suggested wording where it produced one. It carries
  a hidden marker (`<!-- driftguard:report -->`) so repeated pushes *edit*
  the one comment instead of burying the conversation under five stale ones.
- **A commit status** (`driftguard/docs`), which is what branch protection
  rules consume — so "docs must be current to merge" becomes enforceable
  without DriftGuard needing write access to anything else.

Only `breaking` findings fail the check. A `minor` mismatch is worth saying
out loud and not worth blocking a merge over; a bot that blocks on nits gets
switched off.

### Why PR scans persist nothing

This is the part that needed designing rather than writing. The obvious
implementation — run the same scan against the PR's head SHA — is quietly
destructive, because nothing in the schema is branch-aware: there is one
`doc_pages` row per file path and one `api_endpoints` row per method+path.
An open PR that edited a doc page would replace the default branch's copy,
so `get_current_docs` would start serving unmerged text as the repo's
current documentation; `markMissingEndpointsDeprecated` would flag every
endpoint absent from the PR branch and drop them out of all later drift
checks; and `last_scanned_sha` would point at a commit that isn't on the
default branch. Closing the PR without merging reverted none of it.

So `previewScanAtCommit()` reads and returns, and `analyzePreviewDrift()`
runs the same two-layer analysis over that in-memory result. Nothing on the
PR path touches Postgres or Mongo. The repo's stored state keeps describing
the default branch, which is the only thing the MCP server should ever
serve.

## Phase 4.2: hardening

Three gaps the Phase 4.1 review left open, closed together:

- **Pagination.** `GET /api/drift-events` takes `limit` (default 50, capped
  at 200) and an opaque `cursor`, and returns `nextCursor`. Keyset rather
  than `OFFSET`: events are ordered newest-first and new ones arrive while a
  client is paging, so an offset-based page 2 would re-show rows page 1
  already returned — and `OFFSET` makes Postgres walk and discard every
  skipped row. The cursor is `(created_at, id)`, not `created_at` alone,
  because events written in one transaction share a timestamp and a cursor
  that can't break that tie either drops rows or repeats them.
- **Rate limiting.** A token bucket per API key — 120 burst, 120/minute
  sustained — returning `429` with `Retry-After`. Keyed on the authenticated
  user rather than the IP, because agents are the primary caller and a
  runaway loop hammers one key from one address. The counter is
  process-local, which is honest about its scope; the policy in
  `lib/rateLimit.ts` is pure so moving it to Redis is a change of storage,
  not of behaviour.
- **Request IDs.** Every request gets one (`X-Request-Id`, honoured if the
  caller supplies it) and one structured JSON line when it finishes. Now
  that ingestion is asynchronous — the webhook returns `202` and the scan
  happens in another process — the id is the only way to ask "which delivery
  produced this drift event?"

## Phase 6: the case study

Everything up to here proves the system *runs*. This is what tells you
whether the thing it detects actually exists in the wild:

```bash
# GITHUB_TOKEN in .env first — anonymous GitHub allows 60 requests/hour,
# and one repo's file tree can spend that.
npm run case-study -- grafana/grafana gitea/gitea --semantic 25 --out reports/study.md
```

It resolves each repo's default branch, probes for an OpenAPI spec, reads
`docs/**/*.{md,mdx}`, and writes a markdown report: endpoints found, doc
pages read, undocumented endpoints as a percentage, and every contradiction
the model flagged.

Two properties make the output worth quoting:

- **It runs the real analyser.** `previewScanAtCommit()` and
  `analyzePreviewDrift()` are the exact functions the PR bot calls. There is
  no case-study-specific detection path that could be tuned, consciously or
  otherwise, toward a flattering number.
- **It writes nothing.** The preview path exists because PR scans must not
  overwrite default-branch state — and that same property is what lets this
  point at any public repo with no GitHub App, no installation, and no row
  in anyone's database.

The report ends with its own caveats, because the number is only honest
alongside them: doc matching is a heuristic that reads a generated reference
table as "undocumented"; only `docs/` is searched; and semantic verdicts are
one model's opinion, which on a small local model includes false positives.
`--structural-only` skips the LLM entirely when you want the cheap,
deterministic half.

Semantic checks are capped (`--semantic N`, default 25 per repo) because a
300-endpoint spec would otherwise fire 300 sequential model calls. When the
cap bites, the report says so and calls its own contradiction count a floor
rather than a total — a run that quietly stopped looking reads exactly like
a run that found nothing.

## Phase 7: demoing it

Five minutes, no GitHub App, four terminals.

```bash
# 0. Infrastructure + models (once)
docker run -d --name dg-pg -p 5432:5432 \
  -e POSTGRES_USER=driftguard -e POSTGRES_PASSWORD=driftguard \
  -e POSTGRES_DB=driftguard pgvector/pgvector:pg16
docker run -d --name dg-mongo -p 27017:27017 mongo:7
docker run -d --name dg-redis -p 6379:6379 redis:7
ollama pull llama3.1 && ollama pull nomic-embed-text

npm install && npm run migrate
```

```bash
npm run dev          # terminal 1 — API + webhook receiver
npm run worker:dev   # terminal 2 — scans and drift checks
npm run mcp:dev      # terminal 3 — MCP server for agents
npm run seed:demo    # terminal 4 — builds a tenant, prints an API key
```

`seed:demo` runs the real pipeline over a rigged fixture and should report
two drift events: a structural one (`POST /v1/widgets` exists in the spec,
no doc mentions it) and a semantic one (`GET /v1/widgets/{id}`'s doc claims
a numeric id and a 200-with-null-body where the spec says UUID and 404).

The structural finding is the one worth pointing at in conversation. `POST
/v1/widgets` is undocumented *only* because the doc says `GET /v1/widgets` —
a matcher comparing paths alone would call it documented and report nothing.
Adding a method to an existing path is the most common real drift there is,
and it's invisible without method-aware matching (`services/docMatching.ts`).

Then, with the printed key:

```bash
export DG_KEY=dg_live_...

curl -s localhost:4000/api/repos -H "Authorization: Bearer $DG_KEY" | jq
curl -s "localhost:4000/api/drift-events?repoId=<id>&status=open" \
  -H "Authorization: Bearer $DG_KEY" | jq

# the agent-facing path
curl -s localhost:4100/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer $DG_KEY" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"search_docs","arguments":{
         "owner":"acme","repo":"widgets-api","query":"how do I list widgets"}}}'
```

Drop the `Authorization` header from either server and you get a 401 —
including on the MCP write path, which was wide open until the Phase 4.1
review.

## Project status

- [x] Phase 0 — scaffold (Express+TS, Postgres+Mongo, Redis/BullMQ, CI)
- [x] Phase 1 — GitHub App ingestion (webhooks → OpenAPI + doc scan → Postgres/Mongo)
- [x] Phase 2 — drift detection worker (structural + LLM semantic diff, Anthropic or Ollama)
- [x] Phase 3 — MCP server (tools + RAG search over docs)
- [x] Phase 4 — REST API + auth (+ 4.1: review fixes — MCP auth, per-user scoping)
- [x] Phase 4.2 — hardening (pagination, per-key rate limiting, request IDs)
- [x] Phase 5 — GitHub PR bot (comment + commit status, non-destructive PR scans)
- [x] Phase 6 — case study harness (`npm run case-study` against real public repos)
- [x] Phase 7 — packaging (architecture, demo script, GitHub App walkthrough)

### What has and hasn't been exercised

109 unit tests, plus five smoke suites that run against real Postgres,
Mongo, Redis and Ollama rather than mocks — because the bugs that mattered
most in this project were all of the form "this statement touches more rows
than intended", which no amount of mocking can catch.

What none of that covers is **the GitHub App path end to end**. `seed:demo`
writes fixtures directly, the smoke suites drive the repository layer, and
the case study reads public repos through a plain token. So no real webhook
delivery has ever reached this code: Phase 5 is verified at the level of
"does it render and scope correctly", not "does GitHub accept it".

[docs/github-app-setup.md](docs/github-app-setup.md) is the walkthrough that
closes that gap, with a check at every step. It also ends with an honest
list of what would still need doing before this served anyone but its
author.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev:all` | Datastores, migrations and all three services in one terminal |
| `npm run dev` | Start the API with hot reload |
| `npm run worker:dev` | Start the BullMQ worker — repo scans and drift checks (Phase 2+) |
| `npm run mcp:dev` | Start the MCP server (Phase 3+) |
| `npm run migrate` | Apply Postgres migrations |
| `npm run create-api-key -- --username <name>` | Bootstrap the first API key for a user (Phase 4+) |
| `npm run link-installation` | List/claim installations that have no owner |
| `npm run seed:demo` | Seed a full demo tenant (no GitHub App needed) |
| `npm run case-study -- <owner/repo>...` | Run the real analyser against public repos, write a report (Phase 6) |
| `npm run smoke:db` | Repository layer vs. real Postgres |
| `npm run smoke:mcp` | Full MCP server vs. real Postgres+Mongo(+Ollama) |
| `npm run smoke:api` | Full REST API vs. real Postgres |
| `npm run smoke:drift` | Drift-event resolution/dedup scoping vs. real Postgres |
| `npm run smoke:ingestion` | Repo + installation reconciliation vs. real Postgres |
| `npm run build` | Compile to `dist/` |
| `npm start` | Run the compiled API |
| `npm run typecheck` | `tsc --noEmit`, including `scripts/` |
| `npm run lint` | ESLint over `src/` and `scripts/` |
| `npm test` | Vitest (106 tests) |

The three `smoke:*` suites that need only Postgres — `db`, `drift`,
`ingestion` — are the fastest way to check a change hasn't broken the data
layer:

```bash
npm run migrate && npm run smoke:db && npm run smoke:drift && npm run smoke:ingestion
```
