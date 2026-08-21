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
