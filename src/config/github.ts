import { readFileSync } from "node:fs";
import { App } from "@octokit/app";
import { env } from "./env.js";
import {
  handleInstallationCreated,
  handleInstallationDeleted,
  handleInstallationRepositoriesChanged,
  handlePush,
  handlePullRequest,
} from "../services/ingestion.js";

/**
 * Lazily-constructed singleton. Importing this module must not require a
 * configured GitHub App (so `npm run typecheck` / booting the API for
 * unrelated routes still works before you've registered an app) — the
 * error only surfaces when a webhook actually arrives and we try to use it.
 *
 * Note: this file and services/ingestion.ts import each other (ingestion
 * needs getGithubApp() to fetch an installation-scoped client; this file
 * needs the handler functions to wire them up). That's safe under ESM as
 * long as neither side touches the other's export at module-evaluation
 * time — both only call into it from inside functions invoked later,
 * which is the case here.
 */
let app: App | null = null;

export function getGithubApp(): App {
  if (app) return app;

  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY_PATH || !env.GITHUB_WEBHOOK_SECRET) {
    throw new Error(
      "GitHub App is not configured. Set GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_PATH, and " +
        "GITHUB_WEBHOOK_SECRET in .env — see README.md 'Setting up the GitHub App'."
    );
  }

  const privateKey = readFileSync(env.GITHUB_APP_PRIVATE_KEY_PATH, "utf8");

  const instance = new App({
    appId: env.GITHUB_APP_ID,
    privateKey,
    webhooks: { secret: env.GITHUB_WEBHOOK_SECRET },
    oauth: {
      clientId: env.GITHUB_APP_CLIENT_ID ?? "",
      clientSecret: env.GITHUB_APP_CLIENT_SECRET ?? "",
    },
  });

  // Wire GitHub events to the ingestion service. This is the one place
  // that describes "what events does DriftGuard care about".
  instance.webhooks.on("installation.created", ({ payload }) => handleInstallationCreated(payload));
  instance.webhooks.on("installation.deleted", ({ payload }) => handleInstallationDeleted(payload));
  instance.webhooks.on("installation_repositories", ({ payload }) =>
    handleInstallationRepositoriesChanged(payload)
  );
  // `id` is the X-GitHub-Delivery header — threaded through to the scan
  // job so a slow or failed scan can be traced back to the delivery that
  // caused it, which is otherwise impossible once the work is async.
  instance.webhooks.on("push", ({ payload, id }) => handlePush(payload, id));
  instance.webhooks.on(["pull_request.opened", "pull_request.synchronize"], ({ payload, id }) =>
    handlePullRequest(payload, id)
  );
  instance.webhooks.onError((error) => {
    console.error("[github webhook] handler error:", error);
  });

  app = instance;
  return app;
}
