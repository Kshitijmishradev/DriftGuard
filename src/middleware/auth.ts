import type { NextFunction, Request, Response } from "express";
import { hashApiKey } from "../lib/apiKey.js";
import { findActiveApiKeyByHash, touchApiKeyLastUsed } from "../repositories/apiKeys.js";
import { HttpError } from "./errorHandler.js";

// Express's Request type has no notion of "the authenticated caller" out
// of the box — this augments it globally so every route handler gets
// `req.userId` / `req.apiKeyId` typed without an extra import.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      userId?: string;
      apiKeyId?: string;
      /** Set by middleware/requestContext.ts, before authentication runs. */
      requestId?: string;
    }
  }
}

export interface AuthenticatedCaller {
  userId: string;
  apiKeyId: string;
}

/**
 * The actual credential check, deliberately transport-agnostic: the REST
 * API (middleware below) and the MCP server (src/mcp/server.ts) are
 * separate Express apps but must not have separate notions of who a
 * valid caller is. Returns null for "no/invalid credential" — callers
 * decide how to shape the rejection (HTTP JSON vs JSON-RPC).
 */
export async function authenticateApiKey(
  authorizationHeader: string | undefined
): Promise<AuthenticatedCaller | null> {
  if (!authorizationHeader) return null;

  // RFC 7235 says the auth scheme is case-insensitive; some clients and
  // proxies send "bearer". Rejecting those produced a maximally
  // confusing "missing_api_key" for a caller who did send a key.
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  const plaintext = match?.[1]?.trim();
  if (!plaintext) return null;

  const key = await findActiveApiKeyByHash(hashApiKey(plaintext));
  if (!key) return null;

  // Fire-and-forget: a slow/failed timestamp update should never block
  // or fail the actual request it's trying to record.
  touchApiKeyLastUsed(key.id).catch((err) => {
    console.warn(`[auth] failed to update last_used_at for key ${key.id}:`, err);
  });

  return { userId: key.user_id, apiKeyId: key.id };
}

/**
 * Gates the REST API behind `Authorization: Bearer <key>`. Deliberately
 * NOT applied to /webhooks/github (GitHub authenticates those via HMAC
 * signature, not an API key — see routes/githubWebhook.ts) or /health.
 *
 * Authentication only — every route behind this ALSO scopes its queries
 * to `req.userId` at the SQL level (see repositories/repos.ts), rather
 * than trusting that having any valid key is enough.
 */
export async function requireApiKey(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const header = req.header("authorization");

  // "you sent nothing" vs "you sent something that isn't valid" are
  // different problems for the caller to debug, and distinguishing them
  // leaks nothing — the client already knows which one it did.
  if (!header) {
    next(new HttpError(401, "missing_api_key", "Send an API key as: Authorization: Bearer <key>"));
    return;
  }

  const caller = await authenticateApiKey(header);
  if (!caller) {
    next(new HttpError(401, "invalid_api_key", "That API key is not valid, or has been revoked."));
    return;
  }

  req.userId = caller.userId;
  req.apiKeyId = caller.apiKeyId;
  next();
}
