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

  // Plain personal access token, used ONLY by scripts/case-study.ts to
  // read public repos. Nothing in the running product touches it — the
  // app authenticates as a GitHub App installation. Optional because the
  // API serves unauthenticated requests too, just at 60/hour, which one
  // repo's file tree can exhaust on its own.
  GITHUB_TOKEN: z.string().optional(),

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

  // Anthropic has no public embeddings API, so this is Ollama-only for
  // now. nomic-embed-text outputs 768-dim vectors — matches the
  // doc_pages.embedding column (see migration 002). If you change this,
  // you must also change the column's dimension and re-embed everything.
  // `ollama pull nomic-embed-text` once before first use.
  OLLAMA_EMBED_MODEL: z.string().default("nomic-embed-text"),

  // Port the standalone MCP server (src/mcp/server.ts) listens on.
  MCP_PORT: z.coerce.number().default(4100),

  // No default, and a length floor: this keys the HMAC over every stored
  // API key (lib/apiKey.ts). A default here would mean a deploy that
  // forgot to set it silently hashes every credential with a string
  // that's published in this repo — which destroys the exact property
  // the keyed hash exists to provide (a leaked database must not yield
  // forgeable keys). Generate one with:
  //   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  API_KEY_SALT: z.string().min(32, "API_KEY_SALT must be at least 32 characters — generate a random one, don't invent it by hand"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment configuration:");
  console.error(parsed.error.format());
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
