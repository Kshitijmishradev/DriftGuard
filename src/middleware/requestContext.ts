import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

/**
 * Gives every request an id and logs one structured line when it
 * finishes.
 *
 * The id is the point. Ingestion is asynchronous now — a webhook returns
 * 202 and the actual scan happens in another process minutes later — so
 * without a token carried across that boundary there is no way to ask
 * "which delivery produced this drift event?". The same id goes into the
 * response header, the access log, and (via the scan job's `deliveryId`)
 * the worker's logs.
 *
 * One line per completed request, as JSON, on the assumption that
 * something will eventually parse it. Human-readable logging of the same
 * data belongs in the terminal, not in the thing an aggregator reads.
 */
export function requestContext(req: Request, res: Response, next: NextFunction) {
  // Honour an inbound id so a caller that already has a trace can join
  // to it, but never trust its shape — it ends up in logs.
  const inbound = req.header("x-request-id");
  const requestId = inbound && /^[\w.:-]{1,128}$/.test(inbound) ? inbound : randomUUID();

  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);

  const startedAt = process.hrtime.bigint();

  // 'finish' rather than 'close': we want the status actually sent, and
  // 'close' also fires when the client hangs up mid-response.
  res.once("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

    console.log(
      JSON.stringify({
        level: res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info",
        msg: "request",
        requestId,
        method: req.method,
        // The requested path, not the matched route pattern. Express
        // mutates req.baseUrl and req.route during routing and restores
        // them as the stack unwinds, so by the time 'finish' fires they
        // are only trustworthy for requests that completed normally —
        // an error-handled 404 logged "/:id" while its sibling 200
        // logged "/api/drift-events/:id". Query string dropped because
        // it routinely carries cursors and filters nobody wants in a log.
        path: req.originalUrl.split("?")[0],
        status: res.statusCode,
        durationMs: Number(durationMs.toFixed(1)),
        // Present only once authentication has run — absent on 401s,
        // which is itself informative.
        userId: req.userId,
      })
    );
  });

  next();
}
