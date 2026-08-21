import { Router } from "express";
import { z } from "zod";
import { asyncHandler, HttpError } from "../middleware/errorHandler.js";
import { uuidParam } from "../middleware/validate.js";
import { listDriftEventsPage, updateDriftEventStatusForUser } from "../repositories/driftEvents.js";
import { findRepoByIdForUser } from "../repositories/repos.js";
import { clampPageSize, decodeCursor } from "../lib/pagination.js";

export const driftEventsRouter = Router();

const listQuerySchema = z.object({
  repoId: z.string().uuid(),
  status: z.enum(["open", "acknowledged", "resolved", "ignored"]).optional(),
  limit: z.coerce.number().int().positive().optional(),
  cursor: z.string().optional(),
});

driftEventsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    // repoId is required rather than defaulting to "all repos" so the
    // query is always index-backed on (repo_id, status).
    const query = listQuerySchema.parse(req.query);

    // Ownership is enforced here, on the repo, because drift_events has
    // no user column of its own — it reaches the user only through
    // repos -> installations.
    const repo = await findRepoByIdForUser(req.userId!, query.repoId);
    if (!repo) {
      throw new HttpError(404, "repo_not_found");
    }

    const page = await listDriftEventsPage({
      repoId: query.repoId,
      status: query.status,
      limit: clampPageSize(query.limit),
      // An unparseable cursor decodes to null and yields the first page
      // rather than a 400 — see lib/pagination.ts.
      cursor: decodeCursor(query.cursor),
    });

    res.json({ driftEvents: page.items, nextCursor: page.nextCursor });
  })
);

const updateStatusSchema = z.object({
  status: z.enum(["acknowledged", "resolved", "ignored"]),
});

driftEventsRouter.patch(
  "/:id",
  uuidParam("id"),
  asyncHandler(async (req, res) => {
    const body = updateStatusSchema.parse(req.body);

    // One statement does the ownership check and the write together —
    // no read-then-write window in which the row could vanish (drift
    // events cascade-delete with their repo) and leave us returning
    // HTTP 200 with a null body.
    const updated = await updateDriftEventStatusForUser(req.userId!, req.params.id, body.status);
    if (!updated) {
      throw new HttpError(404, "drift_event_not_found");
    }

    res.json({ driftEvent: updated });
  })
);
