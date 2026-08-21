# Repositories

A repository appears here once the GitHub App is installed on it and the
first webhook has been processed. There is no endpoint to create one —
installing the app is how you add a repository, and uninstalling is how
you remove it.

## List your repositories

`GET /api/repos` returns every repository you own.

```bash
curl -s localhost:4000/api/repos \
  -H "Authorization: Bearer $DG_KEY" | jq
```

```json
{
  "repos": [
    {
      "id": "5d139c9e-d497-438a-9ee1-2951a7438acf",
      "owner": "acme",
      "name": "widgets-api",
      "default_branch": "main",
      "openapi_spec_path": "openapi.yaml",
      "docs_glob": "docs/**/*.{md,mdx}",
      "is_active": true,
      "last_scanned_sha": "a1b2c3d"
    }
  ]
}
```

Ownership is enforced in SQL, by joining through the installation record
that captured who installed the app. There is deliberately no unscoped
"list all repositories" function anywhere in the codebase — one that
merely happened not to be reachable from a route today would be one
careless import away from becoming a data leak.

**An empty list when you expect entries usually means the installation
has no recorded owner.** That happens if the `installation` webhook was
never delivered. `npm run link-installation` claims orphaned
installations.

### Fields worth knowing

`openapi_spec_path` is discovered on the first scan by probing known
locations (`openapi.yaml`, `swagger.yaml`, `api/openapi.yaml` and a few
others). It is null until a spec is found.

`docs_glob` controls which files count as documentation. Only the path
prefix and the extension list are used.

`last_scanned_sha` is **always a commit on the default branch.** Pull
request scans never move it — they read the PR's head commit and persist
nothing, so the stored state always describes what has actually merged.

## Get one repository

`GET /api/repos/{id}` returns a single repository plus a summary of what
the most recent scan found.

```bash
curl -s localhost:4000/api/repos/5d139c9e-d497-438a-9ee1-2951a7438acf \
  -H "Authorization: Bearer $DG_KEY" | jq
```

```json
{
  "repo": { "id": "5d139c9e-...", "owner": "acme", "name": "widgets-api" },
  "summary": {
    "activeEndpoints": 12,
    "docPages": 8,
    "openDriftEvents": 3
  }
}
```

`activeEndpoints` excludes endpoints that have been marked deprecated
because they no longer appear in the spec.

`openDriftEvents` counts only events still in `open` status — anything
acknowledged, resolved or ignored is excluded. Use
`GET /api/drift-events` to read the events themselves.

A repository that does not exist, or belongs to someone else, returns
`404` in both cases.
