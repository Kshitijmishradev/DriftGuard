import { Router } from "express";
import { pgHealthCheck } from "../db/postgres.js";
import { mongoHealthCheck } from "../db/mongo.js";
import { asyncHandler } from "../middleware/errorHandler.js";

export const healthRouter = Router();

/**
 * Liveness/readiness probe. Checks both databases so a deploy platform
 * (Railway/Render/Fly) can tell "process is up" apart from "process is
 * actually able to serve traffic."
 */
healthRouter.get(
  "/health",
  asyncHandler(async (_req, res) => {
    const [postgres, mongo] = await Promise.all([pgHealthCheck(), mongoHealthCheck()]);
    const ok = postgres && mongo;
    res.status(ok ? 200 : 503).json({
      status: ok ? "ok" : "degraded",
      postgres,
      mongo,
      timestamp: new Date().toISOString(),
    });
  })
);
