import { describe, expect, test } from "bun:test";
import { fixPrompt } from "../../../src/sentinel/vendor/checks/improvement/fixprompt.ts";
import type { Cluster, Proposal } from "../../../src/sentinel/vendor/checks/improvement/types.ts";

const cluster: Cluster = {
  id: "c1", title: "Quotes a return window the policy tool contradicts", kind: "domain", severity: "high",
  description: "Says 90 days for sale items.", rootCause: "The prompt states the policy from memory.", traceIds: ["t1"],
};
const proposal: Proposal = {
  rank: 1, title: "Quote get_policy", lens: "domain", clusterIds: ["c1"], component: "system_prompt", target: "Returns section",
  change: "Require quoting get_policy.", suggestedText: "Call get_policy and quote it.", evidenceTraceIds: ["t1"],
  expectedEffect: "Fewer contradictions.", confidence: "high", risks: "One more tool call.",
};

describe("fixPrompt", () => {
  test("frames the model's problem and change in fixed wording", () => {
    expect(fixPrompt(proposal, [cluster], "Capcom")).toBe(`Sentinel analyzed the agent "Capcom" from its Astropods traces and found a recurring problem. Fix it in this codebase.

Problem: Quotes a return window the policy tool contradicts
Says 90 days for sale items.
Likely cause: The prompt states the policy from memory.

Change (system prompt, Returns section): Require quoting get_policy.

Use this text:
Call get_policy and quote it.

Expected effect: Fewer contradictions.
Watch for: One more tool call.

Rules: change only what this fix needs, keep everything that works today working, and never copy conversation content into code or tests.`);
  });

  test("leaves out what a proposal doesn't have", () => {
    const text = fixPrompt({ ...proposal, suggestedText: "", risks: "", target: "" }, [cluster], "Capcom");
    expect(text).toContain("Change (system prompt): Require quoting get_policy.");
    expect(text).not.toContain("Use this text");
    expect(text).not.toContain("Watch for");
    expect(text).not.toMatch(/\n{3,}/);
  });
});
