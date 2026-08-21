# Drift events

A drift event is one problem found between a repository's OpenAPI spec
and its documentation. There are two kinds.

**Undocumented endpoint** — the endpoint exists in the spec and no
documentation page describes it. Structural, deterministic, and detected
without consulting a model.

**Documentation mismatch** — the endpoint is documented, but the
documentation contradicts the spec. Detected by asking a language model
to compare the spec fragment against the page.

Matching is method-aware. If a line mentioning an endpoint's path also
names an HTTP method, it only counts for that method — so a page saying
`GET /v1/widgets` does not make `POST /v1/widgets` documented. A line
that names the path but no method counts for any method, because prose
like "the /v1/widgets endpoint is rate limited" should not be punished
for being method-agnostic.

## List drift events

`GET /api/drift-events` returns one page of events for a repository,
newest first.

```bash
curl -s "localhost:4000/api/drift-events?repoId=$REPO_ID&status=open" \
  -H "Authorization: Bearer $DG_KEY" | jq
```

```json
{
  "driftEvents": [
    {
      "id": "9f8e7d6c-...",
      "repo_id": "5d139c9e-...",
      "endpoint_id": "1a2b3c4d-...",
      "doc_page_id": null,
      "severity": "breaking",
      "summary": "Undocumented endpoint: POST /v1/widgets has no matching documentation page.",
      "suggested_fix": null,
      "status": "open",
      "commit_sha": "a1b2c3d",
      "created_at": "2026-08-21T09:14:22.104Z",
      "resolved_at": null
    }
  ],
  "nextCursor": null
}
```

### Parameters

`repoId` is **required**. It does not default to "all your repositories"
— requiring it keeps the query index-backed on `(repo_id, status)`.

`status` filters to one of `open`, `acknowledged`, `resolved` or
`ignored`. Omit it to get every status.

`limit` sets the page size. It defaults to 50, and anything above 200 is
clamped to 200 rather than honoured — an unbounded page is the thing
pagination exists to prevent.

`cursor` continues a previous page. Pass back the `nextCursor` from the
last response; a `nextCursor` of null means there are no more pages.

### Why a cursor and not an offset

Events are ordered newest-first and new ones arrive while a client is
paging. With `OFFSET`, page two would silently re-show rows page one
already returned, and the database would walk and discard every skipped
row on the way to deep pages.

The cursor names the last row seen, so neither happens. It encodes both
the timestamp and the id, because several events written in one
transaction can share a timestamp, and a cursor that cannot break that
tie either drops rows or repeats them.

A cursor that fails to parse is treated as no cursor and returns the
first page, rather than failing the request.

## Update a drift event's status

`PATCH /api/drift-events/{id}` moves an event to `acknowledged`,
`resolved` or `ignored`.

```bash
curl -s -X PATCH localhost:4000/api/drift-events/9f8e7d6c-... \
  -H "Authorization: Bearer $DG_KEY" \
  -H "Content-Type: application/json" \
  -d '{"status":"resolved"}' | jq
```

```json
{
  "driftEvent": { "id": "9f8e7d6c-...", "status": "resolved" }
}
```

Moving an event back to `open` is not supported — the next scan reopens
anything still drifting on its own.

The ownership check and the write happen in a single statement, so there
is no window in which the row could vanish between confirming it exists
and updating it.

## Events close themselves

You rarely need to resolve anything by hand. When a later scan finds
that an endpoint now has documentation, or that a previously
contradictory page now matches the spec, the corresponding events are
resolved automatically.

That closing is scoped two ways, both of which took a bug to get right.
By kind, because a clean semantic verdict says nothing about whether the
endpoint is still undocumented. And by page, because an endpoint
described by two pages can have one accurate and one wrong — verifying
the accurate one must not close the other one's still-valid event.

Use `ignored` for drift you have decided not to fix. It will not be
reopened by later scans.
