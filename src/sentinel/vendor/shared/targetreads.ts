import type { AstropodsClient } from "./astropods.ts";
import { summarizeUsage, type UsageSummary, withInsights } from "./cost.ts";
import {
  classifyEvaluators,
  customEvaluators,
  describeRules,
  type EvaluatorOverview,
  type EvaluatorRules,
  rulesFrom,
  rulesSignature,
} from "./evaluators.ts";
import type { LlmConfig } from "./llm.ts";
import type { EvaluatorRule } from "./signals.ts";
import type { Span } from "./telemetry.ts";
import type { Usage } from "./types.ts";

/** What a run reads about its target besides the traces. Each read only adds a note when it fails. */
export interface TargetReads {
  client: AstropodsClient;
  deploymentId: string;
  root: Span;
  notes: string[];
  errorMessage: (error: unknown) => string;
}

/**
 * The target's evaluator list, and flag rules for its own evaluators, classified
 * once per definition. Returns the cache to keep when it changed; built-in rules apply either way.
 */
export async function readEvaluatorRules(
  t: TargetReads,
  llm: LlmConfig | null,
  start: string,
  end: string,
  cached: EvaluatorRules | undefined,
  usage: Usage = { calls: 0, promptTokens: 0, completionTokens: 0 },
): Promise<{ rules: Record<string, EvaluatorRule>; overview: EvaluatorOverview[]; cache?: EvaluatorRules; failed?: boolean }> {
  let overview: EvaluatorOverview[];
  try {
    overview = await t.client.getEvaluationOverview(t.deploymentId, start, end);
  } catch (e) {
    t.notes.push(`Couldn't read the agent's evaluators, so only their results on traces count: ${t.errorMessage(e)}`);
    return { rules: {}, overview: [], failed: true };
  }
  const custom = customEvaluators(overview);
  if (!custom.length) return { rules: {}, overview };
  if (!llm) {
    t.notes.push("The agent has custom evaluators, but no model is configured to interpret them.");
    return { rules: {}, overview };
  }
  const signature = rulesSignature(custom);
  let cache: EvaluatorRules | undefined;
  if (cached?.signature !== signature) {
    try {
      cache = { signature, evaluators: await classifyEvaluators(llm, custom, usage, t.root) };
    } catch (e) {
      t.notes.push(`Couldn't interpret the agent's custom evaluators: ${String(e instanceof Error ? e.message : e).slice(0, 200)}`);
      return { rules: {}, overview };
    }
  }
  const evaluators = (cache ?? cached!).evaluators;
  t.notes.push(...describeRules(evaluators));
  return { rules: rulesFrom(evaluators), overview, cache };
}

/** The deployment's 30-day requests, tokens and spend. */
export async function readUsage(t: TargetReads): Promise<UsageSummary | undefined> {
  const span = t.root.child("fetch_usage", "tool").input({ deploymentId: t.deploymentId });
  try {
    let usage = summarizeUsage(await t.client.getUsage(t.deploymentId)) ?? undefined;
    if (usage) {
      try {
        usage = withInsights(usage, await t.client.getInsights(t.deploymentId)) ?? usage;
      } catch (e) {
        t.notes.push(`Couldn't read the agent's insights, so input and output tokens per request are missing: ${t.errorMessage(e)}`);
      }
    }
    span.output(usage ?? { empty: true }).end();
    if (usage) t.notes.push(`Read the agent's last ${usage.days} days of usage: ${usage.requestsPerDay} requests and $${usage.costPerDay.toFixed(2)} of model spend per day.`);
    return usage;
  } catch (e) {
    span.error(e).end();
    t.notes.push(`Couldn't read the agent's usage, so cost estimates use the traces alone: ${t.errorMessage(e)}`);
    return undefined;
  }
}
