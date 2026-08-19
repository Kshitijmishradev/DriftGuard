import { env } from "../../config/env.js";
import { anthropicProvider } from "./anthropicProvider.js";
import { ollamaProvider } from "./ollamaProvider.js";
import type { SemanticDriftInput, SemanticDriftResult } from "./types.js";

export type { SemanticDriftResult, SemanticDriftInput } from "./types.js";

/**
 * Picks the provider based on LLM_PROVIDER — everything downstream
 * (services/driftDetection.ts) just calls checkSemanticDrift and
 * doesn't care whether it's hitting Claude's API or a local Ollama
 * daemon. See llm/types.ts for the shared contract, anthropicProvider.ts
 * / ollamaProvider.ts for the implementations.
 */
export async function checkSemanticDrift(input: SemanticDriftInput): Promise<SemanticDriftResult | null> {
  const provider = env.LLM_PROVIDER === "ollama" ? ollamaProvider : anthropicProvider;
  return provider.checkSemanticDrift(input);
}
