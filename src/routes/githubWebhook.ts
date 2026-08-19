import express, { Router } from "express";
import { getGithubApp } from "../config/github.js";
import { asyncHandler, HttpError } from "../middleware/errorHandler.js";

export const githubWebhookRouter = Router();

// Signature verification needs the exact raw request bytes, so this
// route gets its own raw-body parser instead of the app-wide
// express.json() (which is mounted after this router in src/index.ts).
githubWebhookRouter.use(express.raw({ type: "application/json" }));

githubWebhookRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const id = req.header("x-github-delivery");
    const name = req.header("x-github-event");
    const signature = req.header("x-hub-signature-256");

    if (!id || !name || !signature) {
      throw new HttpError(400, "missing_github_webhook_headers");
    }

    const payload = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : String(req.body);

    try {
      await getGithubApp().webhooks.verifyAndReceive({ id, name: name as never, payload, signature });
    } catch (err) {
      // Signature mismatch or unregistered event name — respond 400 so
      // GitHub's delivery log shows a clear failure instead of a 500.
      console.warn(`[github webhook] rejected delivery ${id} (${name}):`, err);
      res.status(400).json({ error: "webhook_verification_failed" });
      return;
    }

    res.status(202).json({ received: true });
  })
);
