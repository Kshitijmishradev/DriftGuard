import { env } from "../../config/env.js";
import { SYSTEM_PROMPT, buildUserPrompt, parseModelResponse } from "./types.js";
import type { LlmProvider, SemanticDriftInput, SemanticDriftResult } from "./types.js";

/**
 * Local, free, unlimited — talks to a locally-running Ollama daemon
 * (https://ollama.com) over its REST API. This is the provider to use
 * for anything more than a handful of spot checks: the Phase 6 case
 * study runs the drift check against every endpoint in a repo's
 * history, which would add up in real API spend but costs nothing here.
 *
 * Requires `ollama pull <model>` once before first use, and `ollama
 * serve` (or the desktop app) running locally.
 */
export const ollamaProvider: LlmProvider = {
  name: "ollama",

  async checkSemanticDrift(input: SemanticDriftInput): Promise<SemanticDriftResult | null> {
    try {
      const response = await fetch(`${env.OLLAMA_BASE_URL}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: env.OLLAMA_MODEL,
          stream: false,
          format: "json",
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: buildUserPrompt(input) },
          ],
        }),
      });

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        console.error(`[llm:ollama] request failed (${response.status}): ${body}`);
        return null;
      }

      const data = (await response.json()) as { message?: { content?: string } };
      const text = data.message?.content;
      if (!text) return null;

      return parseModelResponse(text);
    } catch (err) {
      if (err instanceof TypeError && /fetch failed/i.test(err.message)) {
        console.error(
          `[llm:ollama] couldn't reach Ollama at ${env.OLLAMA_BASE_URL} — is 'ollama serve' running ` +
            `and have you run 'ollama pull ${env.OLLAMA_MODEL}'?`
        );
      } else {
        console.error("[llm:ollama] semantic drift check failed:", err);
      }
      return null;
    }
  },
};
