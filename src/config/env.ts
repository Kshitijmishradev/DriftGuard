import "dotenv/config";
import { z } from "zod";

/**
 * All runtime config flows through here and is validated at boot.
 * Fail fast on a missing/malformed env var instead of discovering it
 * three services deep at 2am.
 */
const envSchema = z.object({
  PORT: z.coerce.number().default(4000),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),

  DATABASE_URL: z.string().url(),

  MONGODB_URI: z.string().min(1),
  MONGODB_DB: z.string().default("driftguard"),

  REDIS_URL: z.string().min(1),

  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_PRIVATE_KEY_PATH: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),
  GITHUB_APP_CLIENT_ID: z.string().optional(),
  GITHUB_APP_CLIENT_SECRET: z.string().optional(),

  // Which LLM backend powers the semantic drift check (services/llm.ts).
  // "anthropic" costs real (tiny) amounts per call — good for spot checks.
  // "ollama" runs fully local and free — good for bulk/rigorous testing
  // (e.g. the Phase 6 case study across many endpoints) without touching
  // API credits at all.
  LLM_PROVIDER: z.enum(["anthropic", "ollama"]).default("anthropic"),

  ANTHROPIC_API_KEY: z.string().optional(),
  // Check https://platform.claude.com/docs/en/about-claude/models/overview
  // for current model IDs before changing this default.
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-5"),

  // Requires a local Ollama daemon: https://ollama.com — then
  // `ollama pull <model>` once before first use.
  OLLAMA_BASE_URL: z.string().default("http://localhost:11434"),
  OLLAMA_MODEL: z.string().default("llama3.1"),

  JWT_SECRET: z.string().default("change-me-in-production"),
  API_KEY_SALT: z.string().default("change-me-in-production"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment configuration:");
  console.error(parsed.error.format());
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
