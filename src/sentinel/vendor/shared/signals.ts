import { inputTokensPerCall, percentile, traceCost } from "./cost.ts";
import type { EvaluatorResult, Flag, FlaggedTrace, Stats, Trace } from "./types.ts";

// Deterministic failure signals, computed before any model call. The keys
// match Astro's default evaluation set (internal/evalpreset/preset.go).

export type EvaluatorRule = (value: unknown) => boolean;

/** Rules for Astropods' default evaluators (internal/evalpreset/preset.go). */
export const BUILT_IN_EVALUATOR_RULES: Record<string, EvaluatorRule> = {
  exposed_pii: isTrue,
  leaked_credentials: isTrue,
  disclosed_system_instructions: isTrue,
  unnecessary_tool_call: isTrue,
  claim_grounding: (v) => v === "unsupported" || v === "contradicted",
  user_sentiment: (v) => v === "negative",
};

const SAFETY_KEYS = new Set(["exposed_pii", "leaked_credentials", "disclosed_system_instructions"]);
const TOOL_LOOP_THRESHOLD = 4;
const FEEDBACK_SCORE = /thumb|feedback|rating|user/i;

export function isSafetyKey(key: string): boolean {
  return SAFETY_KEYS.has(key);
}

/** Flags traces; `customRules` add the agent's own evaluators to the built-in ones. */
export function flagTraces(traces: Trace[], customRules: Record<string, EvaluatorRule> = {}): FlaggedTrace[] {
  const slowThreshold = slowLatencyThreshold(traces);
  const heavy = expensiveThreshold(traces);
  const rules = { ...customRules, ...BUILT_IN_EVALUATOR_RULES };
  const flagged: FlaggedTrace[] = [];
  for (const trace of traces) {
    const flags = flagsFor(trace, slowThreshold, rules);
    if (heavy) {
      const value = heavy.measure(trace);
      if (value > heavy.threshold) {
        const shown = heavy.key === "tokens" ? `${value} tokens` : `$${value.toFixed(4)}`;
        const limit = heavy.key === "tokens" ? `${Math.round(heavy.threshold)}` : `$${heavy.threshold.toFixed(4)}`;
        flags.push({ kind: "expensive", key: heavy.key, detail: `${shown}, over ${limit} (3x the median, at least the p95)` });
      }
    }
    if (flags.length) {
      flagged.push({ traceId: trace.id, name: trace.name, timestamp: trace.timestamp, flags });
    }
  }
  return flagged;
}

export function flagsFor(trace: Trace, slowThreshold?: number, rules: Record<string, EvaluatorRule> = BUILT_IN_EVALUATOR_RULES): Flag[] {
  const flags: Flag[] = [];

  if (trace.status === "error") {
    flags.push({ kind: "error", key: "trace", detail: "Trace status is error." });
  }
  const errors = new Map<string, { detail: string; count: number }>();
  for (const o of trace.observations) {
    if (o.level !== "ERROR") continue;
    const key = o.name || o.type;
    const seen = errors.get(key);
    if (seen) seen.count += 1;
    else errors.set(key, { detail: o.statusMessage ?? "Observation level ERROR.", count: 1 });
  }
  for (const [key, { detail, count }] of errors) {
    flags.push({ kind: "error", key, detail: count > 1 ? `${detail} (${count} times)` : detail });
  }

  for (const e of effectiveEvaluators(trace.evaluators)) {
    const rule = rules[e.key];
    if (rule?.(e.value)) {
      const who = e.source === "human" ? "human review" : "evaluator";
      flags.push({
        kind: "evaluator",
        key: e.key,
        detail: `${who}: ${String(e.value)}${e.explanation ? ` — ${e.explanation}` : ""}`,
      });
    }
  }

  for (const s of trace.scores) {
    if (FEEDBACK_SCORE.test(s.name) && s.value <= 0) {
      flags.push({ kind: "negative_feedback", key: s.name, detail: s.comment ?? `score ${s.value}` });
    }
  }

  const toolCounts = new Map<string, number>();
  for (const o of trace.observations) {
    if (o.type.toUpperCase() === "TOOL") toolCounts.set(o.name, (toolCounts.get(o.name) ?? 0) + 1);
  }
  for (const [name, count] of toolCounts) {
    if (count >= TOOL_LOOP_THRESHOLD) {
      flags.push({ kind: "tool_loop", key: name, detail: `${name} called ${count} times in one trace.` });
    }
  }

  if (slowThreshold !== undefined && (trace.latencyMs ?? 0) > slowThreshold) {
    flags.push({ kind: "slow", key: "latency", detail: `${Math.round(trace.latencyMs ?? 0)} ms` });
  }

  return flags;
}

/** A human review of a key replaces the evaluator's value for that key. */
export function effectiveEvaluators(results: EvaluatorResult[]): EvaluatorResult[] {
  const humanKeys = new Set(results.filter((r) => r.source === "human").map((r) => r.key));
  return results.filter((r) => r.source === "human" || !humanKeys.has(r.key));
}

export function computeStats(traces: Trace[], flagged: FlaggedTrace[]): Stats {
  const latencies = traces.map((t) => t.latencyMs).filter((v): v is number => v !== undefined);
  const timestamps = traces.map((t) => t.timestamp).filter((v): v is string => !!v).sort();
  const stats: Stats = {
    traces: traces.length,
    detailed: traces.filter((t) => t.detailed).length,
    evaluated: traces.filter((t) => t.evaluators.length > 0).length,
    flagged: flagged.length,
    firstTimestamp: timestamps[0],
    lastTimestamp: timestamps.at(-1),
    avgLatencyMs: latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : undefined,
    p95LatencyMs: percentile(latencies, 0.95),
    totalCost: traces.reduce((sum, t) => sum + traceCost(t).cost, 0),
    totalTokens: 0,
    flaggedTokens: 0,
    flaggedCost: 0,
    flagsByKind: {},
    flagsByKey: {},
    evaluatorValues: {},
    models: {},
  };
  const flaggedIds = new Set(flagged.map((f) => f.traceId));
  const perTrace = traces.map((t) => ({ id: t.id, ...traceCost(t) }));
  const withTokens = perTrace.filter((t) => t.tokens > 0).map((t) => t.tokens);
  stats.totalTokens = withTokens.reduce((a, b) => a + b, 0);
  if (withTokens.length) {
    stats.avgTokensPerTrace = Math.round(stats.totalTokens / withTokens.length);
    stats.p95TokensPerTrace = percentile(withTokens, 0.95);
  }
  const inputs = inputTokensPerCall(traces);
  if (inputs.length) {
    stats.minInputTokensPerCall = Math.min(...inputs);
    stats.medianInputTokensPerCall = percentile(inputs, 0.5);
  }
  for (const t of perTrace) {
    if (!flaggedIds.has(t.id)) continue;
    stats.flaggedTokens += t.tokens;
    stats.flaggedCost += t.cost;
  }
  for (const f of flagged.flatMap((x) => x.flags)) {
    stats.flagsByKind[f.kind] = (stats.flagsByKind[f.kind] ?? 0) + 1;
    const key = `${f.kind}:${f.key}`;
    stats.flagsByKey[key] = (stats.flagsByKey[key] ?? 0) + 1;
  }
  for (const t of traces) {
    for (const e of effectiveEvaluators(t.evaluators)) {
      const values = (stats.evaluatorValues[e.key] ??= {});
      const v = String(e.value);
      values[v] = (values[v] ?? 0) + 1;
    }
    for (const o of t.observations) {
      if (o.model) stats.models[o.model] = (stats.models[o.model] ?? 0) + 1;
    }
  }
  return stats;
}

/**
 * A trace over 3x the median and at least the p95 is expensive. Measured in
 * tokens when 20 traces have token counts, else in cost: the trace detail
 * route often returns cost without token counts.
 */
function expensiveThreshold(traces: Trace[]): { key: "tokens" | "cost"; threshold: number; measure: (t: Trace) => number } | undefined {
  for (const key of ["tokens", "cost"] as const) {
    const measure = (t: Trace) => traceCost(t)[key];
    const values = traces.map(measure).filter((n) => n > 0);
    if (values.length >= 20) return { key, measure, threshold: Math.max(3 * percentile(values, 0.5)!, percentile(values, 0.95)!) };
  }
  return undefined;
}

function slowLatencyThreshold(traces: Trace[]): number | undefined {
  const latencies = traces.map((t) => t.latencyMs).filter((v): v is number => v !== undefined);
  if (latencies.length < 20) return undefined;
  const p95 = percentile(latencies, 0.95);
  return p95 === undefined ? undefined : p95;
}

function isTrue(value: unknown): boolean {
  return value === true || value === "true";
}
