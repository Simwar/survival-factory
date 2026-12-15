import { createHash } from "node:crypto";
import { chatJSON, type LlmConfig } from "./llm.ts";
import { BUILT_IN_EVALUATOR_RULES, type EvaluatorRule } from "./signals.ts";
import type { Span } from "./telemetry.ts";
import type { Usage } from "./types.ts";

// An agent's own evaluators (EVALUATION.yaml) say what they measure, not which
// values are bad. A model reads each one's label, description, and observed
// values once, and the result is cached until the definitions change.

/** One evaluator as GET /deployments/{id}/evaluations/overview describes it. */
export interface EvaluatorOverview {
  key: string;
  label?: string;
  description?: string;
  output_type?: string;
  values?: { value: string; count: number }[];
}

export interface ClassifiedEvaluator {
  key: string;
  label: string;
  /** Values that mean a problem, lowercased. */
  problemValues: string[];
  problemBelow: number | null;
  problemAbove: number | null;
  reason: string;
}

export interface EvaluatorRules {
  signature: string;
  evaluators: ClassifiedEvaluator[];
}

const SYSTEM = `You classify an AI agent's custom evaluators. Each one scores the agent's responses. Decide which of its output values mean the response has a problem.

- boolean: problem_values is ["true"] when true means a problem (for example "Hallucinated", "Off topic"), ["false"] when false means a problem (for example "Answered the question", "Followed policy").
- enum: list the values that mean a problem.
- number: set problem_below or problem_above to the threshold that means a problem.
- When the label and description don't make it clear, leave problem_values empty and both thresholds null. Never guess.

Reply with one JSON object only:
{"evaluators":[{"key":"...","problem_values":[],"problem_below":null,"problem_above":null,"reason":"one short sentence"}]}`;

/** The custom evaluators worth classifying: not built in, and not free text. */
export function customEvaluators(overview: EvaluatorOverview[]): EvaluatorOverview[] {
  return overview.filter((e) => e.key && !(e.key in BUILT_IN_EVALUATOR_RULES) && e.output_type !== "string");
}

/** Changes when an evaluator is added, removed, or redefined; not when new values are counted. */
export function rulesSignature(evaluators: EvaluatorOverview[]): string {
  const parts = evaluators
    .map((e) => [e.key, e.label ?? "", e.description ?? "", e.output_type ?? ""].join("\u0000"))
    .sort();
  return createHash("sha256").update(parts.join("\u0001")).digest("hex").slice(0, 16);
}

export async function classifyEvaluators(
  llm: LlmConfig,
  evaluators: EvaluatorOverview[],
  usage: Usage,
  parent?: Span,
): Promise<ClassifiedEvaluator[]> {
  if (!evaluators.length) return [];
  const input = evaluators.map((e) => ({
    key: e.key,
    label: e.label ?? e.key,
    description: e.description ?? "",
    output_type: e.output_type ?? "",
    observed_values: (e.values ?? []).map((v) => v.value).slice(0, 20),
  }));
  const reply = await chatJSON<{ evaluators?: RawClassification[] }>(
    llm,
    SYSTEM,
    JSON.stringify({ evaluators: input }, null, 2),
    usage,
    2048,
    parent && { parent, name: "classify_evaluators" },
  );
  const known = new Map(evaluators.map((e) => [e.key, e]));
  return (reply.evaluators ?? []).flatMap((r) => {
    const source = r.key ? known.get(r.key) : undefined;
    if (!source) return [];
    return [{
      key: source.key,
      label: source.label ?? source.key,
      problemValues: (r.problem_values ?? []).filter((v) => typeof v === "string").map((v) => v.toLowerCase()),
      problemBelow: typeof r.problem_below === "number" ? r.problem_below : null,
      problemAbove: typeof r.problem_above === "number" ? r.problem_above : null,
      reason: typeof r.reason === "string" ? r.reason : "",
    }];
  });
}

/** Flag rules for the classified evaluators that have a clear meaning. */
export function rulesFrom(evaluators: ClassifiedEvaluator[]): Record<string, EvaluatorRule> {
  const rules: Record<string, EvaluatorRule> = {};
  for (const e of evaluators) {
    if (!e.problemValues.length && e.problemBelow === null && e.problemAbove === null) continue;
    rules[e.key] = (value) => {
      if (typeof value === "number") {
        return (e.problemBelow !== null && value < e.problemBelow) || (e.problemAbove !== null && value > e.problemAbove);
      }
      return e.problemValues.includes(String(value).toLowerCase());
    };
  }
  return rules;
}

/** One line per rule, for the analysis notes. */
export function describeRules(evaluators: ClassifiedEvaluator[]): string[] {
  return evaluators.map((e) => {
    const conditions = [
      e.problemValues.length ? `is ${e.problemValues.join(" or ")}` : "",
      e.problemBelow !== null ? `is below ${e.problemBelow}` : "",
      e.problemAbove !== null ? `is above ${e.problemAbove}` : "",
    ].filter(Boolean);
    return conditions.length
      ? `${e.label} flags a trace when it ${conditions.join(" or ")}.`
      : `${e.label} isn't used for flags: its meaning wasn't clear.`;
  });
}

interface RawClassification {
  key?: string;
  problem_values?: unknown[];
  problem_below?: unknown;
  problem_above?: unknown;
  reason?: unknown;
}
