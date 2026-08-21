import { Router } from "express";
import { z } from "zod";
import { asyncHandler, HttpError } from "../middleware/errorHandler.js";
import { uuidParam } from "../middleware/validate.js";
import { createApiKey, listApiKeysForUser, revokeApiKey } from "../repositories/apiKeys.js";

/**
 * Self-service key management, once you already have one key to
 * authenticate with. The very first key for a brand-new user has to
 * come from somewhere else — see scripts/create-api-key.ts — since
 * there's no GitHub OAuth login flow yet to bootstrap a session from.
 */
export const apiKeysRouter = Router();

const createKeySchema = z.object({
  name: z.string().min(1).max(200),
});

apiKeysRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const keys = await listApiKeysForUser(req.userId!);
    // Never return key_hash — it's a stored secret, not just an internal id.
    res.json({
      apiKeys: keys.map((k) => ({
        id: k.id,
        name: k.name,
        prefix: k.key_prefix,
        lastUsedAt: k.last_used_at,
        createdAt: k.created_at,
        revokedAt: k.revoked_at,
      })),
    });
  })
);

apiKeysRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const body = createKeySchema.parse(req.body);
    const { row, plaintext } = await createApiKey(req.userId!, body.name);
    res.status(201).json({
      id: row.id,
      name: row.name,
      prefix: row.key_prefix,
      createdAt: row.created_at,
      // The one and only time this is ever returned — not recoverable after this response.
      key: plaintext,
    });
  })
);

apiKeysRouter.delete(
  "/:id",
  uuidParam("id"),
  asyncHandler(async (req, res) => {
    // Refuse to revoke the key being used to make this very request.
    // Otherwise a user with one key can 204 themselves into a state
    // where every subsequent call — including POST here to mint a
    // replacement — 401s, and the only recovery is shell access to run
    // scripts/create-api-key.ts. Revoking a *different* key is fine;
    // rotation is "create the new one, then revoke the old one".
    if (req.params.id === req.apiKeyId) {
      throw new HttpError(
        409,
        "cannot_revoke_active_key",
        "This is the key you're authenticating with. Create a replacement first, then revoke this one with the new key."
      );
    }

    const revoked = await revokeApiKey(req.params.id, req.userId!);
    if (!revoked) {
      throw new HttpError(404, "api_key_not_found");
    }
    res.status(204).send();
  })
);
