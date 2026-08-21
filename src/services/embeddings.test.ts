import { afterEach, describe, expect, it, vi } from "vitest";
import { embedText, embedTexts } from "./embeddings.js";

describe("embeddings", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts a batch of texts to /api/embed and returns their vectors", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ embeddings: [[0.1, 0.2], [0.3, 0.4]] }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await embedTexts(["hello", "world"]);

    expect(result).toEqual([[0.1, 0.2], [0.3, 0.4]]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toContain("/api/embed");
    const body = JSON.parse(options.body);
    expect(body.input).toEqual(["hello", "world"]);
  });

  it("embedText returns a single vector by unwrapping the batch call", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ embeddings: [[1, 2, 3]] }) })
    );

    const result = await embedText("hello");
    expect(result).toEqual([1, 2, 3]);
  });

  it("returns null (not a throw) on a non-ok response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 404, text: async () => "model not found" })
    );

    const result = await embedText("hello");
    expect(result).toBeNull();
  });

  it("returns null (not a throw) when Ollama isn't reachable at all", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    const result = await embedText("hello");
    expect(result).toBeNull();
  });

  it("returns an empty array for an empty input without calling fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await embedTexts([]);
    expect(result).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
