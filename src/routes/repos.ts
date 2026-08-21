import { Router } from "express";
import { asyncHandler, HttpError } from "../middleware/errorHandler.js";
import { uuidParam } from "../middleware/validate.js";
import { listReposForUser, findRepoByIdForUser } from "../repositories/repos.js";
import { listEndpointsForRepo } from "../repositories/endpoints.js";
import { listDocPagesForRepo } from "../repositories/docPages.js";
import { listDriftEventsForRepo } from "../repositories/driftEvents.js";

/**
 * Read-only: repos are created by the GitHub App webhook flow
 * (services/ingestion.ts), not through this API.
 *
 * Both routes scope to the authenticated user at the SQL level. A repo
 * belonging to someone else is indistinguishable from one that doesn't
 * exist (404, not 403) so this can't be used to probe which repos
 * DriftGuard tracks for other people.
 */
export const reposRouter = Router();

reposRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const repos = await listReposForUser(req.userId!);
    res.json({ repos });
  })
);

reposRouter.get(
  "/:id",
  uuidParam("id"),
  asyncHandler(async (req, res) => {
    const repo = await findRepoByIdForUser(req.userId!, req.params.id);
    if (!repo) {
      throw new HttpError(404, "repo_not_found");
    }

    const [endpoints, docPages, openDriftEvents] = await Promise.all([
      listEndpointsForRepo(repo.id),
      listDocPagesForRepo(repo.id),
      listDriftEventsForRepo(repo.id, "open"),
    ]);

    res.json({
      repo,
      summary: {
        activeEndpoints: endpoints.length,
        docPages: docPages.length,
        openDriftEvents: openDriftEvents.length,
      },
    });
  })
);
