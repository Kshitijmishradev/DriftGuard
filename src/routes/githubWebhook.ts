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
    const webhooks = getGithubApp().webhooks;

    // Verification and dispatch are two separate steps on purpose.
    //
    // verifyAndReceive() collapses them: Octokit rethrows any error a
    // handler threw as an AggregateError from the same call that checks
    // the HMAC, so the catch block could not tell "this request is
    // forged" from "Postgres was briefly down". Everything came back as
    // 400 webhook_verification_failed — which is both a lie in the
    // delivery log and, because 4xx tells GitHub not to retry, a silent
    // permanent drop of a legitimate event.
    if (!(await webhooks.verify(payload, signature))) {
      console.warn(`[github webhook] signature rejected for delivery ${id} (${name})`);
      res.status(400).json({ error: "webhook_verification_failed" });
      return;
    }

    try {
      await webhooks.receive({ id, name: name as never, payload: JSON.parse(payload) });
    } catch (err) {
      // The signature was good, so this is our bug or our outage, not a
      // bad caller. 500 is both honest and useful: GitHub retries 5xx,
      // which is exactly what we want for a transient failure.
      console.error(`[github webhook] handler failed for delivery ${id} (${name}):`, err);
      res.status(500).json({ error: "webhook_handler_failed", deliveryId: id });
      return;
    }

    res.status(202).json({ received: true });
  })
);
