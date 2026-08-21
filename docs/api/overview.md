# API overview

DriftGuard's REST API is read-mostly. Repositories are never created
through it — they arrive via the GitHub App webhook and are scanned by a
background worker. What the API gives you is a view of what was found,
plus the ability to act on it.

The base URL in local development is `http://localhost:4000`.

## Authentication

Every route under `/api` requires an API key, passed as a bearer token:

```bash
curl -s localhost:4000/api/repos \
  -H "Authorization: Bearer dg_live_..."
```

The scheme name is matched case-insensitively, so `bearer` works as well
as `Bearer` — RFC 7235 says the scheme is case-insensitive, and clients
in the wild disagree about which casing to send.

A missing, malformed, unknown or revoked key returns `401`.

Keys are high-entropy random tokens, so only a keyed hash of each one is
stored. That is why a key's plaintext is shown exactly once, when it is
created, and cannot be recovered afterwards.

`/health` and `/webhooks/github` are the two routes that do not take an
API key. The first has nothing worth protecting; the second
authenticates differently, by verifying GitHub's HMAC signature over the
raw request body.

## Errors

Every error response is JSON with a stable machine-readable `error`
code, including 404s on unmatched routes:

```json
{ "error": "repo_not_found" }
```

Some errors add a human-readable `message`, and validation failures add
`details` describing what failed.

**A resource belonging to another user returns `404`, not `403`.** That
is deliberate: a 403 would confirm the resource exists, which would let
anyone probe what DriftGuard tracks for other people. "Not yours" and
"not there" are intentionally indistinguishable.

A malformed UUID in a path also returns `404` rather than reaching the
database and producing a 500.

## Rate limiting

Requests are metered per API key — not per IP address, because agents
are the primary caller and a runaway loop hammers one key from one
address.

The limit is a token bucket: 120 requests of burst, refilling at 120 per
minute. Exceeding it returns `429` with a `Retry-After` header in
seconds, alongside `X-RateLimit-Limit` and `X-RateLimit-Remaining`.

## Request tracing

Every response carries an `X-Request-Id`. Supply your own via the
`X-Request-Id` request header and it will be echoed back and used in the
server's logs instead.

This matters more than it looks, because ingestion is asynchronous: a
webhook returns `202` and the scan it triggers happens in another
process, possibly minutes later. The request id is what connects the two.
