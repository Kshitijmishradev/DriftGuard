import { describe, expect, it } from "vitest";
import { parseModelResponse } from "./types.js";

describe("parseModelResponse", () => {
  it("parses a clean JSON response", () => {
    const result = parseModelResponse('{"severity":"breaking","summary":"missing field","suggestedFix":"add x"}');
    expect(result).toEqual({ severity: "breaking", summary: "missing field", suggestedFix: "add x" });
  });

  it("strips a markdown fence some models add despite instructions not to", () => {
    const result = parseModelResponse('```json\n{"severity":"none","summary":"looks accurate","suggestedFix":null}\n```');
    expect(result).toEqual({ severity: "none", summary: "looks accurate", suggestedFix: null });
  });

  it("returns null for an invalid severity value instead of throwing", () => {
    const result = parseModelResponse('{"severity":"catastrophic","summary":"x"}');
    expect(result).toBeNull();
  });

  it("returns null for unparseable garbage instead of throwing", () => {
    const result = parseModelResponse("not json at all");
    expect(result).toBeNull();
  });

  it("defaults suggestedFix to null when omitted", () => {
    const result = parseModelResponse('{"severity":"minor","summary":"x"}');
    expect(result?.suggestedFix).toBeNull();
  });
});
