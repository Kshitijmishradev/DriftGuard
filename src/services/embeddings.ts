import { env } from "../config/env.js";

/**
 * Embeddings, kept as their own small pluggable module for the same
 * reason services/llm/ is pluggable: Ollama is the free local default,
 * but nothing here assumes Ollama specifically. Anthropic doesn't
 * publish a public embeddings API at all (they partner with Voyage AI
 * for that), so "ollama" is the only provider today — swapping in a
 * paid provider later just means adding a branch here, same pattern
 * as services/llm/index.ts.
 */

interface OllamaEmbedResponse {
  embeddings: number[][];
}

/**
 * The width of doc_pages.embedding, fixed by migration 002. pgvector
 * enforces it exactly, so any model whose output differs cannot be
 * stored at all.
 */
export const EMBEDDING_DIMENSIONS = 768;

/**
 * Boot-time check that the configured embedding model produces vectors
 * the schema can actually hold.
 *
 * OLLAMA_EMBED_MODEL is validated as a free-form string, so a plausible
 * typo — `mxbai-embed-large` (1024 dims), `all-minilm` (384) — used to
 * be discovered only mid-scan, as a throw from the first UPDATE, which
 * aborted the scan before markScanned() and enqueueDriftCheck() and so
 * silently switched off drift detection for the whole repo. Finding out
 * at startup is strictly better than finding out per doc page.
 *
 * Deliberately tolerant of an absent Ollama: embeddings are optional
 * (only the MCP search_docs tool needs them) and everything else must
 * keep working without them. A *wrong* model is a misconfiguration and
 * throws; an *unreachable* daemon is a warning.
 */
export async function assertEmbeddingDimension(): Promise<void> {
  const probe = await embedText("dimension check");

  if (!probe) {
    console.warn(
      `[embeddings] could not verify ${env.OLLAMA_EMBED_MODEL} against Ollama at ${env.OLLAMA_BASE_URL} — ` +
        `semantic search will be unavailable until it is reachable (\`ollama serve\`, ` +
        `\`ollama pull ${env.OLLAMA_EMBED_MODEL}\`). Drift detection is unaffected.`
    );
    return;
  }

  if (probe.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `OLLAMA_EMBED_MODEL="${env.OLLAMA_EMBED_MODEL}" produces ${probe.length}-dimensional vectors, but ` +
        `doc_pages.embedding is vector(${EMBEDDING_DIMENSIONS}) (see migration 002). Every embedding write ` +
        `would fail. Either set OLLAMA_EMBED_MODEL to a ${EMBEDDING_DIMENSIONS}-dim model such as ` +
        `nomic-embed-text, or add a migration widening the column and re-embed every existing page.`
    );
  }

  console.log(
    `[embeddings] ${env.OLLAMA_EMBED_MODEL} verified at ${EMBEDDING_DIMENSIONS} dimensions`
  );
}

/**
 * Embeds a single piece of text. Returns null (never throws) on any
 * failure — embeddings are a "nice to have" for semantic search, not
 * something that should take down a scan if Ollama isn't running.
 */
export async function embedText(text: string): Promise<number[] | null> {
  const results = await embedTexts([text]);
  return results?.[0] ?? null;
}

/**
 * Batched embedding — Ollama's /api/embed accepts an array of inputs
 * in one request, which is both faster and friendlier to the local
 * model than one HTTP round-trip per doc page.
 */
export async function embedTexts(texts: string[]): Promise<Array<number[] | null> | null> {
  if (texts.length === 0) return [];

  try {
    const response = await fetch(`${env.OLLAMA_BASE_URL}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: env.OLLAMA_EMBED_MODEL,
        input: texts,
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      console.warn(`[embeddings] Ollama returned ${response.status}: ${body}`);
      return texts.map(() => null);
    }

    const data = (await response.json()) as OllamaEmbedResponse;
    if (!Array.isArray(data.embeddings)) {
      console.warn("[embeddings] Ollama response missing embeddings array");
      return texts.map(() => null);
    }
    return data.embeddings;
  } catch (err) {
    console.warn(
      `[embeddings] could not reach Ollama at ${env.OLLAMA_BASE_URL} (is it running? \`ollama serve\`):`,
      err instanceof Error ? err.message : err
    );
    return texts.map(() => null);
  }
}
