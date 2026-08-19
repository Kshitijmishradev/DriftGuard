-- DriftGuard initial schema
-- Relational state lives here (Postgres). Large/versioned raw doc & spec
-- content lives in Mongo — see src/db/mongo.ts. This split mirrors the
-- Postgres + MongoDB stack listed in Mintlify's backend job description.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Users authenticate via GitHub OAuth (dashboard) and/or API keys
-- (programmatic + agent access to the MCP/REST layer).
CREATE TABLE IF NOT EXISTS users (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id       BIGINT UNIQUE NOT NULL,
  username        TEXT NOT NULL,
  email           TEXT,
  avatar_url      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per GitHub App installation (an org or user account that
-- installed DriftGuard).
CREATE TABLE IF NOT EXISTS installations (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  github_installation_id  BIGINT UNIQUE NOT NULL,
  account_login           TEXT NOT NULL,
  account_type            TEXT NOT NULL CHECK (account_type IN ('User', 'Organization')),
  installed_by_user_id    UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per repo DriftGuard is watching.
CREATE TABLE IF NOT EXISTS repos (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id     UUID NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  github_repo_id      BIGINT UNIQUE NOT NULL,
  owner               TEXT NOT NULL,
  name                TEXT NOT NULL,
  default_branch      TEXT NOT NULL DEFAULT 'main',
  openapi_spec_path   TEXT,             -- e.g. "openapi.yaml"
  docs_glob           TEXT DEFAULT 'docs/**/*.{md,mdx}',
  is_active           BOOLEAN NOT NULL DEFAULT true,
  last_scanned_sha    TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner, name)
);

-- One row per known API endpoint (parsed from the OpenAPI spec).
-- Points at the Mongo snapshot holding the raw spec fragment.
CREATE TABLE IF NOT EXISTS api_endpoints (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repo_id             UUID NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  method              TEXT NOT NULL,
  path                TEXT NOT NULL,
  spec_hash           TEXT NOT NULL,      -- hash of the endpoint's spec fragment, for cheap diffing
  mongo_snapshot_id    TEXT,               -- _id of latest openapi_snapshots doc in Mongo
  last_seen_commit_sha TEXT,
  is_deprecated       BOOLEAN NOT NULL DEFAULT false,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (repo_id, method, path)
);

-- One row per known doc page. Points at the Mongo snapshot holding the
-- raw markdown/MDX content, plus an embedding for RAG search.
CREATE TABLE IF NOT EXISTS doc_pages (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repo_id             UUID NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  file_path           TEXT NOT NULL,
  content_hash        TEXT NOT NULL,
  mongo_snapshot_id    TEXT,
  embedding           vector(1536),        -- for search_docs() in the MCP server
  last_verified_at    TIMESTAMPTZ,          -- last time drift-checked with no issues found
  last_seen_commit_sha TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (repo_id, file_path)
);

CREATE INDEX IF NOT EXISTS doc_pages_embedding_idx
  ON doc_pages USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);

-- The core table: every time the drift worker flags a mismatch between
-- an endpoint and the doc page that's supposed to describe it.
CREATE TABLE IF NOT EXISTS drift_events (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repo_id             UUID NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  endpoint_id         UUID REFERENCES api_endpoints(id) ON DELETE SET NULL,
  doc_page_id         UUID REFERENCES doc_pages(id) ON DELETE SET NULL,
  severity            TEXT NOT NULL CHECK (severity IN ('none', 'minor', 'breaking')),
  summary             TEXT NOT NULL,       -- human-readable description of the drift
  suggested_fix       TEXT,                -- LLM-proposed doc patch (diff or replacement text)
  status               TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved', 'ignored')),
  pr_comment_url       TEXT,                -- link to the GitHub PR comment, once posted
  commit_sha           TEXT NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at          TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS drift_events_repo_status_idx ON drift_events (repo_id, status);
CREATE INDEX IF NOT EXISTS drift_events_created_at_idx ON drift_events (created_at DESC);

-- API keys for programmatic + MCP/agent access (hashed, never store plaintext).
CREATE TABLE IF NOT EXISTS api_keys (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  key_prefix    TEXT NOT NULL,   -- first 8 chars, shown in dashboard for identification
  last_used_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at    TIMESTAMPTZ
);
