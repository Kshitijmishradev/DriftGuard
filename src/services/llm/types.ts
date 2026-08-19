export interface SemanticDriftResult {
  severity: "none" | "minor" | "breaking";
  summary: string;
  suggestedFix: string | null;
}

export interface SemanticDriftInput {
  endpointMethod: string;
  endpointPath: string;
  specFragment: unknown;
  docContent: string;
}

/** Every provider implements exactly this — swap providers without touching driftDetection.ts. */
export interface LlmProvider {
  name: string;
  checkSemanticDrift(input: SemanticDriftInput): Promise<SemanticDriftResult | null>;
}

export const SYSTEM_PROMPT = `You are a documentation-accuracy checker for an API. You will be given an
OpenAPI operation (the ground truth for how the endpoint currently behaves) and a doc page that
is supposed to describe it. Decide whether the doc page is still an accurate description.

Respond with ONLY a JSON object, no prose, no markdown fences:
{
  "severity": "none" | "minor" | "breaking",
  "summary": "one sentence explaining the verdict",
  "suggestedFix": "a short markdown snippet the doc page should be changed to, or null if severity is none"
}

Guidance:
- "none": the doc is accurate (wording differences are fine, factual differences are not).
- "minor": the doc is stale but not misleading in a way that would break an integration (e.g. missing a new optional field).
- "breaking": the doc describes behavior that no longer exists, or omits something a developer needs to not break (e.g. a new required field, a changed auth requirement, a removed field it still documents).`;

export function buildUserPrompt(input: SemanticDriftInput): string {
  return [
    `Endpoint: ${input.endpointMethod.toUpperCase()} ${input.endpointPath}`,
    "",
    "Current OpenAPI operation (ground truth):",
    "```json",
    JSON.stringify(input.specFragment, null, 2),
    "```",
    "",
    "Doc page content that's supposed to describe it:",
    "```",
    input.docContent.slice(0, 8000), // keep prompts bounded on very large doc pages
    "```",
  ].join("\n");
}

/** Shared response parsing — every provider returns raw text, parsed the same way. */
export function parseModelResponse(raw: string): SemanticDriftResult | null {
  try {
    // Models occasionally wrap JSON in a fence despite instructions not to; strip it defensively.
    const jsonText = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
    const parsed = JSON.parse(jsonText);

    if (!["none", "minor", "breaking"].includes(parsed.severity)) return null;
    if (typeof parsed.summary !== "string") return null;

    return {
      severity: parsed.severity,
      summary: parsed.summary,
      suggestedFix: typeof parsed.suggestedFix === "string" ? parsed.suggestedFix : null,
    };
  } catch (err) {
    console.error("[llm] failed to parse model response as JSON:", raw, err);
    return null;
  }
}
