import Anthropic from "@anthropic-ai/sdk";
import { env } from "../../config/env.js";
import { SYSTEM_PROMPT, buildUserPrompt, parseModelResponse } from "./types.js";
import type { LlmProvider, SemanticDriftInput, SemanticDriftResult } from "./types.js";

/**
 * Real Claude API calls — a fraction of a cent per check given the
 * bounded prompt size, but still real spend against your account
 * balance. Good for spot-checking a handful of endpoints; use the
 * Ollama provider (see ollamaProvider.ts) for bulk/repeated runs like
 * the Phase 6 case study.
 */
let client: Anthropic | null = null;

function getClient(): Anthropic | null {
  if (!env.ANTHROPIC_API_KEY) return null;
  if (!client) client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  return client;
}

export const anthropicProvider: LlmProvider = {
  name: "anthropic",

  async checkSemanticDrift(input: SemanticDriftInput): Promise<SemanticDriftResult | null> {
    const anthropic = getClient();
    if (!anthropic) {
      console.warn("[llm:anthropic] ANTHROPIC_API_KEY not set — skipping semantic drift check");
      return null;
    }

    try {
      const message = await anthropic.messages.create({
        model: env.ANTHROPIC_MODEL,
        max_tokens: 1024,
        system: SYSTEM_PROMPT,
        messages: [{ role: "user", content: buildUserPrompt(input) }],
      });

      const textBlock = message.content.find((block) => block.type === "text");
      if (!textBlock || textBlock.type !== "text") return null;

      return parseModelResponse(textBlock.text);
    } catch (err) {
      console.error("[llm:anthropic] semantic drift check failed:", err);
      return null;
    }
  },
};
