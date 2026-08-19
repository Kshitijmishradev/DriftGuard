import { afterEach, describe, expect, it, vi } from "vitest";
import { ollamaProvider } from "./ollamaProvider.js";

const sampleInput = {
  endpointMethod: "get",
  endpointPath: "/v1/users",
  specFragment: { summary: "List users" },
  docContent: "GET /v1/users returns a list of users.",
};

describe("ollamaProvider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts to /api/chat and parses the model's JSON reply", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        message: { content: '{"severity":"none","summary":"accurate","suggestedFix":null}' },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await ollamaProvider.checkSemanticDrift(sampleInput);

    expect(result).toEqual({ severity: "none", summary: "accurate", suggestedFix: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toContain("/api/chat");
    const body = JSON.parse(options.body);
    expect(body.messages).toHaveLength(2);
    expect(body.messages[1].content).toContain("/v1/users");
  });

  it("returns null (not a throw) when Ollama responds with an error status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => "model not found" })
    );

    const result = await ollamaProvider.checkSemanticDrift(sampleInput);
    expect(result).toBeNull();
  });

  it("returns null (not a throw) when the daemon isn't reachable at all", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("fetch failed"))
    );

    const result = await ollamaProvider.checkSemanticDrift(sampleInput);
    expect(result).toBeNull();
  });
});
