import { Router } from "express";

/**
 * Fleshed out in Phase 4 (REST API + auth). Stubbed here so the app
 * boots and the route tree is visible from Phase 0 onward.
 */
export const driftEventsRouter = Router();

driftEventsRouter.get("/", (_req, res) => {
  res.status(501).json({ error: "not_implemented", note: "Drift events API lands in Phase 4." });
});
