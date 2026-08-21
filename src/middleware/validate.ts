import type { NextFunction, Request, Response } from "express";
import { HttpError } from "./errorHandler.js";

/**
 * Deliberately matches what Postgres's `uuid` type actually accepts —
 * any 32 hex digits in the 8-4-4-4-12 layout — rather than enforcing
 * RFC 4122 version/variant nibbles.
 *
 * A version-strict regex rejects values Postgres would have handled
 * perfectly well, most notably the nil UUID
 * (00000000-0000-0000-0000-000000000000), which has version 0. That
 * would turn a legitimate "no such row" 404 into a validation 404 for
 * the wrong reason, and would reject v6/v7/v8 ids if this schema ever
 * adopted them. The job of this guard is only to keep malformed input
 * from reaching the driver — not to have opinions about UUID versions.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Guards a `:id`-style path param that maps to a Postgres UUID column.
 *
 * Without this, `GET /api/repos/not-a-uuid` reaches Postgres, which
 * throws `22P02 invalid input syntax for type uuid`. That's neither an
 * HttpError nor a ZodError, so it fell through to the generic branch in
 * errorHandler and returned **500 internal_server_error** — meaning any
 * scanner, typo, or stale dashboard link generates a fake server error,
 * polluting error rates and paging whoever's on call.
 *
 * Responds 404 rather than 400 deliberately: to a client, "that id
 * can't identify anything" and "no such resource" are the same
 * situation, and 404 avoids advertising the id format.
 */
export function uuidParam(paramName = "id") {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const value = req.params[paramName];
    if (!value || !UUID_RE.test(value)) {
      next(new HttpError(404, "not_found"));
      return;
    }
    next();
  };
}
