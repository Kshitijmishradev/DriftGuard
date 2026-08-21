# Getting started

DriftGuard is self-hosted infrastructure, not a service you sign up for.
There is no hosted instance and no GitHub Marketplace listing, so running
it means standing up three datastores, registering **your own** GitHub
App, and pointing it at your repositories.

That last point is the one that surprises people, so it's worth stating
plainly up front: you cannot install someone else's DriftGuard app. The
private key and webhook URL belong to whoever deployed it. Every
deployment registers its own.

## What you need

| | |
|---|---|
| Node | 20 or newer |
| PostgreSQL | **with the `pgvector` extension** — stock Postgres won't do |
| MongoDB | 7 or newer |
| Redis | for the job queues |
| A model backend | Ollama locally, or an Anthropic API key |

`docker compose up -d --wait` provides the first three, using the
`pgvector/pgvector:pg16` image. The migration runs `CREATE EXTENSION
vector`, which needs a superuser role — fine in the Docker image, but on
managed Postgres (Supabase, Neon, RDS) your app role usually isn't
superuser, so enable the extension through the provider's console first or
the migration fails with `permission denied to create extension "vector"`.

## 1. Configure

```bash
cp .env.example .env
```

Four values have no workable defaults:

```bash
DATABASE_URL=postgres://driftguard:driftguard@localhost:5432/driftguard
MONGODB_URI=mongodb://localhost:27017
REDIS_URL=redis://localhost:6379
API_KEY_SALT=      # 32+ chars — see below
```

Generate the salt:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**`API_KEY_SALT` deliberately has no default.** It keys the HMAC over
every stored API key, so a leaked database is only non-forgeable while
that salt stays secret — shipping a fallback would destroy the exact
property the keyed hash exists to provide. Config validation enforces a
32-character minimum and exits rather than starting without it.

Rotating it later invalidates every key ever issued.

## 2. Choose a model backend

Set `LLM_PROVIDER` to `ollama` or `anthropic`.

**Ollama** is free, local and unlimited — the right choice for
development and for bulk runs like the case study, which checks every
endpoint in a repository.

```bash
ollama pull llama3.1          # semantic verdicts
ollama pull nomic-embed-text  # embeddings for search_docs
```

Be aware of the quality ceiling: on DriftGuard's own accurate
documentation, `llama3.1` flagged 13 of 13 pages as contradicting the
spec. Every one was a false positive. For verdicts you intend to act on,
use Anthropic.

**Anthropic** needs `ANTHROPIC_API_KEY`. Semantic checks then cost money
per endpoint, which is why `maxSemanticChecks` exists — a 300-endpoint
spec would otherwise fire 300 model calls from one webhook.

Either way, an unreachable or unconfigured provider **does not break
anything**. The worker logs a warning and skips the semantic layer.
Structural detection — which endpoints have no documentation at all —
always runs, with no model involved.

### Embeddings are Ollama-only

Anthropic publishes no embeddings API, so the MCP `search_docs` tool
depends on Ollama regardless of `LLM_PROVIDER`. `OLLAMA_EMBED_MODEL`
defaults to `nomic-embed-text`, which produces 768-dimension vectors —
matching the column width fixed by migration 002.

Point it at a different-sized model and every embedding write fails.
There's a boot-time check for exactly this, because the failure used to
surface mid-scan and silently abort drift detection for the whole repo.

## 3. Run it

```bash
npm install
npm run dev:all
```

Then confirm:

```bash
curl -s localhost:4000/health | jq
```

You want `{"status":"ok","postgres":true,"mongo":true}`. A `degraded`
response names which datastore is unreachable.

## 4. See it work, without GitHub

```bash
npm run seed:demo
```

This builds a complete tenant and runs the real drift check over it. Two
events should appear: one structural (`POST /v1/widgets` exists in the
spec, nothing documents it) and one semantic (the docs for
`GET /v1/widgets/{id}` claim a numeric id where the spec says UUID).

It prints an API key — shown once — and `curl` commands for both the REST
API and the MCP server. Drop the `Authorization` header from either and
you get a 401, including on the MCP write path.

## 5. Connect GitHub

Full walkthrough with a verification step at each stage:
**[github-app-setup.md](github-app-setup.md)**.

The short version: register an app, give it four permissions
(Contents read, Metadata read, Pull requests write, **Commit statuses
write**), subscribe to four events, point its webhook at
`https://your-host/webhooks/github`, and install it on a repository that
keeps an OpenAPI spec and a `docs/` folder.

Commit statuses is the one people miss. Without it the bot posts its
comment and then 403s on the check — so the job fails *after* doing
visible work, which reads like a bug rather than a missing permission.

## 6. Get an API key

There's no signup or OAuth flow, so the first credential comes from a
shell:

```bash
npm run create-api-key -- --username alice --github-id 123456 --name "local dev"
```

`--github-id` matters more than it looks. Every user-facing query joins
through the installation that recorded who installed the app, so if the
id doesn't match what GitHub reports, your repositories scan perfectly
and appear in nobody's `GET /api/repos`. `npm run link-installation`
rescues installations that ended up without an owner.

After the first key, `POST /api/api-keys` issues more self-service.

## What a repository needs

- An **OpenAPI spec** at one of eight probed paths — `openapi.yaml`,
  `openapi.yml`, `openapi.json`, `swagger.yaml`, `swagger.yml`,
  `.github/openapi.yaml`, `api/openapi.yaml`, `docs/openapi.yaml`. The
  discovered path is remembered after the first scan.
- **Documentation** matching `docs/**/*.{md,mdx}`.

Repositories with no spec at a known path scan cleanly and report
nothing, because there are no endpoints to check.

## What this isn't, yet

Worth knowing before you invest in it:

- **No dashboard.** REST API and MCP only.
- **No login.** Keys are minted over SSH.
- **No team access.** Only the person who clicked Install sees the
  repositories. Teammates get nothing until a memberships model exists —
  that's a product decision, not a missing function.
- **Rate limiting is per-process.** The counter is an in-memory map, so
  two API instances each enforce their own limit. Fine for stopping
  runaway loops, wrong for anything you'd bill on.
- **Migrations are forward-only.** No rollback.

The end of [github-app-setup.md](github-app-setup.md) has the fuller list
of what would need doing before this served anyone but its author.
