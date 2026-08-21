# Connecting DriftGuard to GitHub

This is the last unproven part of the system. Everything else has been
verified against real Postgres, real Mongo, real Ollama and a real MCP
client — but no actual webhook delivery has ever reached this code. Working
through this document is what closes that gap.

Every step has a **check** telling you how to know it worked, because the
failure modes here are quiet: a missing permission surfaces as a 403 several
minutes later in a worker log, and a misconfigured branch surfaces as
nothing happening at all.

---

## 1. Expose your local server

GitHub has to reach your machine, so you need a public URL pointing at port
4000.

```bash
ngrok http 4000
```

Copy the `https://` forwarding URL — something like
`https://a1b2-93-184-216-34.ngrok-free.app`.

> **Check:** `curl https://<your-ngrok-url>/health` returns JSON, not an
> ngrok error page. If it doesn't, `npm run dev` isn't running.

Note that a free ngrok URL changes every restart, and you'll have to update
the app's webhook URL each time. That annoyance is the main argument for
deploying somewhere with a stable hostname once you're past first setup.

---

## 2. Create the app

Go to <https://github.com/settings/apps/new>.

| Field | Value |
|---|---|
| **GitHub App name** | anything unique — `driftguard-<yourname>` |
| **Homepage URL** | your repo URL is fine |
| **Webhook URL** | `https://<your-ngrok-url>/webhooks/github` |
| **Webhook secret** | generate one (below) and keep it |

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Permissions

Under **Repository permissions**, set exactly these four:

| Permission | Access | Why |
|---|---|---|
| Contents | **Read-only** | fetch `openapi.yaml` and `docs/**` |
| Metadata | **Read-only** | mandatory for every app |
| Pull requests | **Read & write** | post and edit the drift comment |
| Commit statuses | **Read & write** | the `driftguard/docs` check |

**Commit statuses is the one people miss.** Leave it out and Phase 5 posts
its comment successfully, then throws a 403 on the status — so the job fails
*after* doing visible work, which reads like a bug in the bot rather than a
missing permission.

### Events

Under **Subscribe to events**, tick exactly four:

- `Installation`
- `Installation repositories`
- `Push`
- `Pull request`

These are the four wired up in `src/config/github.ts`. Anything else is
delivered, ignored, and wasted.

### Where can this be installed?

"Only on this account" is right for a portfolio project.

Click **Create GitHub App**.

---

## 3. Collect the credentials

On the app's settings page:

1. Note the **App ID** at the top.
2. Note the **Client ID**, and click **Generate a new client secret**.
3. Scroll to **Private keys** → **Generate a private key**. A `.pem`
   downloads.

Move the key into the repo root:

```bash
mv ~/Downloads/driftguard-*.private-key.pem ~/Downloads/driftguard/github-app-private-key.pem
```

Then fill in `.env`:

```bash
GITHUB_APP_ID=123456
GITHUB_APP_PRIVATE_KEY_PATH=./github-app-private-key.pem
GITHUB_WEBHOOK_SECRET=<the secret from step 2>
GITHUB_APP_CLIENT_ID=Iv1.abc123
GITHUB_APP_CLIENT_SECRET=<the client secret>
```

> **Check:** `.gitignore` already covers `*.pem`. Confirm with
> `git check-ignore -v github-app-private-key.pem` — it should print a
> match. **Never commit this key**; anyone holding it can act as your app on
> every repo it's installed on.

Restart `npm run dev` and `npm run worker:dev` so they pick up the new
config.

---

## 4. Prepare a test repository

Create a small public repo containing an `openapi.yaml` and a `docs/`
folder. The fixture in `scripts/seed-demo.ts` is a good starting point —
copy its spec and its two doc pages, which are deliberately rigged so one
endpoint is undocumented and one doc contradicts the spec.

The minimum that produces an interesting result:

```
openapi.yaml          # 3 endpoints
docs/widgets.md       # documents 2 of them, one of them wrongly
```

---

## 5. Install the app

From the app's settings page → **Install App** → pick your account → select
**Only select repositories** → choose your test repo → **Install**.

> **Check:** your `npm run dev` terminal logs
> `[ingestion] installation created for <you> (1 repos)`.
>
> If nothing appears, open the app's **Advanced** tab. Every delivery is
> listed there with its full request, response and a **Redeliver** button —
> this page is the single most useful debugging tool in this whole document.

Confirm the ownership link landed, since everything user-facing depends on
it:

```bash
psql $DATABASE_URL -c \
  "SELECT account_login, installed_by_user_id FROM installations ORDER BY created_at DESC LIMIT 1;"
```

`installed_by_user_id` must not be null. If it is, `npm run link-installation`
attaches it manually — but a null here on a fresh install is a bug worth
reporting rather than papering over.

---

## 6. Trigger a push scan

Commit anything to the test repo's default branch.

```bash
git commit --allow-empty -m "trigger driftguard" && git push
```

What should happen, in order:

1. **API terminal** — a `202` access-log line, in well under a second. The
   route only verifies, resolves the repo and enqueues; if this takes
   seconds, something is wrong.
2. **Worker terminal** — `[worker] scan <id> at <sha> from delivery <uuid>`,
   then `[scan] owner/repo: parsed N endpoint(s)`, then
   `[scan] ... scanned N doc page(s)`.
3. **Worker terminal** — `[drift] owner/repo@<sha>: N endpoint(s), N
   undocumented, ...`

> **Check:** query the API with a key from `npm run create-api-key`:
> ```bash
> curl -s localhost:4000/api/repos -H "Authorization: Bearer $DG_KEY" | jq
> ```
> Your test repo should be listed. **If the list is empty, the repo exists
> but has no owner** — that's the D10 failure mode, and step 5's check is
> what catches it early.

---

## 7. Trigger the PR bot

Open a pull request that adds an endpoint to `openapi.yaml` without
documenting it.

> **Check:** within a few seconds the PR gets a DriftGuard comment listing
> the undocumented endpoint, and a `driftguard/docs` check appears in the
> merge box showing **failing** (undocumented endpoints are `breaking`).

Push a second commit to the same PR. The existing comment should be **edited
in place**, not duplicated — that's the `<!-- driftguard:report -->` marker
doing its job.

Then add the missing documentation and push again: the comment should flip
to *"Documentation is in sync"* and the check should go green.

> **Check the property that matters most.** After all that, confirm the PR
> never touched your stored default-branch state:
> ```bash
> psql $DATABASE_URL -c "SELECT last_scanned_sha FROM repos WHERE name = '<your-test-repo>';"
> ```
> It must still be the SHA from step 6's push — *not* any PR commit. If it
> moved, preview mode is leaking, and `get_current_docs` is now serving
> unmerged documentation.

---

## Troubleshooting

**Deliveries show 400 `webhook_verification_failed`**
The signature genuinely didn't match: `GITHUB_WEBHOOK_SECRET` differs from
what the app is configured with. Since the split in
`routes/githubWebhook.ts`, a 400 means *only* this — handler failures return
500 now, so the two are no longer confusable.

**Deliveries show 500 `webhook_handler_failed`**
The signature was fine and our code threw. The response includes a
`deliveryId`; grep the API terminal for it to find the stack trace. GitHub
retries 5xx automatically, so fix the cause and the event redelivers on its
own.

**Deliveries succeed, but nothing scans**
Almost always the branch. Push events are only scanned on the repo's default
branch. Check what we stored:
```bash
psql $DATABASE_URL -c "SELECT owner, name, default_branch FROM repos;"
```
It should match GitHub. It's reconciled on every push now, so a stale value
here is a bug rather than an expected state.

**Comment posts, then the job fails**
Missing **Commit statuses: write**. Add it in the app's permissions — GitHub
will ask you to approve the change on the installation before it takes
effect.

**The repo doesn't appear in `GET /api/repos`**
`installed_by_user_id` is null on its installation. Every user-facing query
joins through it. `npm run link-installation` lists and claims orphans.

---

## Before this goes to production

Honest list of what still needs doing beyond "it works locally":

- **Secrets.** The `.pem` and `API_KEY_SALT` currently live on disk in the
  repo root. A real deployment needs a secrets manager, and rotating
  `API_KEY_SALT` invalidates every issued API key — it keys the HMAC.
- **TLS.** The app assumes something in front terminates HTTPS. GitHub will
  not deliver webhooks to plain HTTP.
- **Rate limiting is per-process.** The counter is an in-memory `Map`, so
  two API processes behind a load balancer each enforce the limit
  independently. Fine for stopping runaway loops, wrong for anything you'd
  bill on. `lib/rateLimit.ts` is pure so moving the counter to Redis — a
  dependency you already have — is a change of storage, not of policy.
- **Worker concurrency vs GitHub's secondary limits.** Scans run at
  concurrency 2 for this reason. Raising it on a busy install will earn
  403s that look like permission errors.
- **No migration rollback.** `src/db/migrate.ts` is forward-only and says so
  in its own comment; anything with real data wants `node-pg-migrate` or
  similar.
- **Ollama isn't a production LLM story.** It's free and local, which is
  right for development and for the Phase 6 case study. A deployment should
  set `LLM_PROVIDER=anthropic` — and be aware that semantic checks then cost
  money per endpoint, which is exactly why `maxSemanticChecks` exists.
