import { afterAll, describe, expect, test } from "bun:test";
import {
  classifyEvaluators,
  customEvaluators,
  describeRules,
  rulesFrom,
  rulesSignature,
  type EvaluatorOverview,
} from "../../../src/sentinel/vendor/shared/evaluators.ts";
import { flagTraces } from "../../../src/sentinel/vendor/shared/signals.ts";
import type { Trace } from "../../../src/sentinel/vendor/shared/types.ts";

const overview: EvaluatorOverview[] = [
  { key: "claim_grounding", label: "Claim grounding", output_type: "enum" },
  { key: "hallucinated", label: "Hallucinated", description: "The answer states facts not in the tools' output.", output_type: "boolean", values: [{ value: "true", count: 3 }] },
  { key: "resolved", label: "Resolved", description: "The user's issue was fully resolved.", output_type: "boolean" },
  { key: "politeness", label: "Politeness", output_type: "number" },
  { key: "vibe", label: "Vibe", output_type: "enum", values: [{ value: "x", count: 1 }] },
  { key: "summary", label: "Summary", output_type: "string" },
];

const gateway = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as { messages: { content: string }[] };
    const asked = JSON.parse(body.messages[1]!.content).evaluators.map((e: { key: string }) => e.key);
    const reply = {
      evaluators: [
        { key: "hallucinated", problem_values: ["TRUE"], problem_below: null, problem_above: null, reason: "True means invented facts." },
        { key: "resolved", problem_values: ["false"], reason: "False means unresolved." },
        { key: "politeness", problem_values: [], problem_below: 3, problem_above: null, reason: "Low scores are rude." },
        { key: "vibe", problem_values: [], problem_below: null, problem_above: null, reason: "Unclear." },
        { key: "not_asked", problem_values: ["true"] },
      ],
      asked,
    };
    return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }], usage: { prompt_tokens: 5, completion_tokens: 5 } });
  },
});
afterAll(() => gateway.stop());
const llm = { baseUrl: `http://localhost:${gateway.port}/v1`, apiKey: "k", model: "m" };

function trace(id: string, evaluators: [string, unknown][]): Trace {
  return {
    id, name: "chat", tags: [], observations: [], scores: [], detailed: true,
    evaluators: evaluators.map(([key, value]) => ({ key, value, source: "evaluator" as const })),
  };
}

describe("custom evaluators", () => {
  test("classifies only custom, non-text evaluators", () => {
    expect(customEvaluators(overview).map((e) => e.key)).toEqual(["hallucinated", "resolved", "politeness", "vibe"]);
  });

  test("keys the cache on definitions, not on counted values", () => {
    const more = overview.map((e) => (e.key === "hallucinated" ? { ...e, values: [{ value: "true", count: 9 }, { value: "false", count: 2 }] } : e));
    expect(rulesSignature(customEvaluators(more))).toBe(rulesSignature(customEvaluators(overview)));
    const redefined = overview.map((e) => (e.key === "resolved" ? { ...e, description: "Changed." } : e));
    expect(rulesSignature(customEvaluators(redefined))).not.toBe(rulesSignature(customEvaluators(overview)));
  });

  test("turns the model's reading into flag rules, dropping unknown keys and unclear evaluators", async () => {
    const classified = await classifyEvaluators(llm, customEvaluators(overview), { calls: 0, promptTokens: 0, completionTokens: 0 });
    expect(classified.map((c) => c.key)).toEqual(["hallucinated", "resolved", "politeness", "vibe"]);
    expect(classified[0]!.problemValues).toEqual(["true"]);

    const rules = rulesFrom(classified);
    expect(Object.keys(rules).sort()).toEqual(["hallucinated", "politeness", "resolved"]);

    const flagged = flagTraces(
      [
        trace("bad-1", [["hallucinated", true]]),
        trace("bad-2", [["resolved", "false"]]),
        trace("bad-3", [["politeness", 2]]),
        trace("ok", [["hallucinated", false], ["resolved", true], ["politeness", 4], ["vibe", "x"]]),
      ],
      rules,
    );
    expect(flagged.map((f) => f.traceId)).toEqual(["bad-1", "bad-2", "bad-3"]);
    expect(flagged[0]!.flags[0]).toMatchObject({ kind: "evaluator", key: "hallucinated" });

    expect(describeRules(classified)).toEqual([
      "Hallucinated flags a trace when it is true.",
      "Resolved flags a trace when it is false.",
      "Politeness flags a trace when it is below 3.",
      "Vibe isn't used for flags: its meaning wasn't clear.",
    ]);
  });

  test("never overrides a built-in evaluator's rule", () => {
    const flagged = flagTraces([trace("t", [["claim_grounding", "grounded"]])], { claim_grounding: () => true });
    expect(flagged).toEqual([]);
  });

  test("counts evaluated traces in the stats", async () => {
    const { computeStats } = await import("../../../src/sentinel/vendor/shared/signals.ts");
    const traces = [trace("a", [["resolved", true]]), trace("b", [])];
    expect(computeStats(traces, []).evaluated).toBe(1);
  });
});
