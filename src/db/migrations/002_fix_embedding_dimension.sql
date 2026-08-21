-- 001_init.sql sized doc_pages.embedding as vector(1536), a generic
-- guess made before Phase 3 picked an actual embedding model. Phase 3
-- defaults to Ollama's nomic-embed-text (free, local, no API key —
-- Anthropic doesn't offer a public embeddings API at all, so Ollama is
-- the natural free default here), which outputs 768-dimensional
-- vectors. pgvector enforces the column's dimension exactly, so this
-- has to be fixed before anything can be written to it.

DROP INDEX IF EXISTS doc_pages_embedding_idx;

ALTER TABLE doc_pages ALTER COLUMN embedding TYPE vector(768);

CREATE INDEX doc_pages_embedding_idx
  ON doc_pages USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);
