import { describe, expect, it, vi } from "vitest";
import { Webhooks } from "@octokit/webhooks";

/**
 * routes/githubWebhook.ts delegates entirely to
 * `app.webhooks.verifyAndReceive({ id, name, payload, signature })` —
 * the exact same API surface as the plain `Webhooks` class. This test
 * exercises that mechanism directly (real HMAC signing/verification,
 * no mocking) without needing a full GitHub App (private key, live
 * Postgres/Mongo) just to prove the header/signature wiring is right.
 */
describe("GitHub webhook signature verification (same call pattern as routes/githubWebhook.ts)", () => {
  it("accepts a correctly signed payload and routes it to the right handler", async () => {
    const webhooks = new Webhooks({ secret: "test-secret" });
    const onPing = vi.fn();
    webhooks.on("ping", ({ payload }) => onPing(payload));

    const payload = JSON.stringify({ zen: "Keep it logically awesome." });
    const signature = await webhooks.sign(payload);

    await webhooks.verifyAndReceive({
      id: "delivery-1",
      name: "ping",
      payload,
      signature,
    });

    expect(onPing).toHaveBeenCalledWith({ zen: "Keep it logically awesome." });
  });

  it("rejects a payload whose signature doesn't match (tampered body or wrong secret)", async () => {
    const webhooks = new Webhooks({ secret: "test-secret" });
    const payload = JSON.stringify({ zen: "original" });
    const signature = await webhooks.sign(payload);

    const tamperedPayload = JSON.stringify({ zen: "tampered" });

    await expect(
      webhooks.verifyAndReceive({
        id: "delivery-2",
        name: "ping",
        payload: tamperedPayload,
        signature, // signature was computed for the original payload
      })
    ).rejects.toThrow();
  });
});
