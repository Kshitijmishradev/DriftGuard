# API keys

The same keys authenticate the REST API and the MCP server. An agent
holding one can read your documentation and report problems it finds;
there is no separate agent credential.

## How keys are stored

A key is 32 bytes of randomness, so only a keyed hash of it is stored —
never the key itself. Incoming keys are hashed the same way and looked
up by hash.

Hashing is HMAC-SHA256 rather than bcrypt. Bcrypt is deliberately slow
because it protects low-entropy human-chosen passwords against offline
guessing. An API key is already high-entropy; there is nothing to guess,
and the slowness would just be a cost paid on every request.

The HMAC is keyed with a server-side salt that has no default value.
A leaked database is only non-forgeable while that salt stays secret, so
shipping a fallback would destroy the exact property the keyed hash
exists to provide. **Rotating the salt invalidates every key ever
issued.**

## List your keys

`GET /api/api-keys` returns every key belonging to you, revoked ones
included.

```bash
curl -s localhost:4000/api/api-keys \
  -H "Authorization: Bearer $DG_KEY" | jq
```

```json
{
  "apiKeys": [
    {
      "id": "7c6b5a49-...",
      "name": "ci pipeline",
      "prefix": "dg_live_",
      "lastUsedAt": "2026-08-21T09:14:22.104Z",
      "createdAt": "2026-08-01T11:02:00.000Z",
      "revokedAt": null
    }
  ]
}
```

The stored hash is never returned. `prefix` is the leading characters of
the key, enough to tell entries apart in a list without exposing
anything usable.

`revokedAt` is null for active keys. Revoked keys stay listed rather
than disappearing, so a key you no longer recognise is visible instead
of silently absent.

## Create a key

`POST /api/api-keys` mints a new key and returns its plaintext.

```bash
curl -s -X POST localhost:4000/api/api-keys \
  -H "Authorization: Bearer $DG_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"ci pipeline"}' | jq
```

```json
{
  "id": "7c6b5a49-...",
  "name": "ci pipeline",
  "prefix": "dg_live_",
  "createdAt": "2026-08-21T09:14:22.104Z",
  "key": "dg_live_ostRKUcTGkUBo0HnFPCXb6vaTw9eQkyZ"
}
```

**`key` appears in this response and nowhere else, ever.** Losing it
means creating a replacement. `name` is required, between 1 and 200
characters.

There is a bootstrapping problem here: you need a key to create a key.
The first key for a new user comes from `npm run create-api-key`, run
with shell access, because there is no OAuth login flow yet to establish
a session from.

## Revoke a key

`DELETE /api/api-keys/{id}` revokes a key immediately. Every subsequent
request using it returns 401.

```bash
curl -s -X DELETE localhost:4000/api/api-keys/7c6b5a49-... \
  -H "Authorization: Bearer $DG_KEY" -i
```

A successful revocation returns `204` with no body.

**You cannot revoke the key you are authenticating with.** That attempt
returns `409 cannot_revoke_active_key`. Without the guard, a user with a
single key could revoke themselves into a state where every call —
including creating a replacement — returns 401, recoverable only with
shell access.

So rotation is: create the new key, switch to it, then revoke the old
one using the new one.

Revoking a key that does not exist, already got revoked, or belongs to
someone else all return `404`. Repeating a revocation is therefore safe
but not silent — the second call reports not-found rather than success.
