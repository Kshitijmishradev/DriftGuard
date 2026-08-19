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

  ANTHROPIC_API_KEY: z.string().optional(),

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
