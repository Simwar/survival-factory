import type { Trace } from "./types.ts";

// Tokens and spend, from three sources: the steps of traces already pulled
// (no extra call), the deployment's 30-day usage (GET /deployments/{id}/usage),
// and its daily insights rollup (GET /deployments/{id}/insights), which splits
// input from output tokens. Every number a model sees about cost is computed
// here, so it never has to estimate one.

export interface TraceCost {
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  /** USD as Langfuse prices it. 0 for models without a known price. */
  cost: number;
  modelCalls: number;
}

export function traceCost(trace: Trace): TraceCost {
  let inputTokens = 0;
  let outputTokens = 0;
  let total = 0;
  let stepCost = 0;
  let modelCalls = 0;
  for (const o of trace.observations) {
    const u = o.usage;
    if (u) {
      inputTokens += u.input ?? 0;
      outputTokens += u.output ?? 0;
      total += u.total ?? (u.input ?? 0) + (u.output ?? 0);
    }
    if (o.type.toLowerCase() === "generation") modelCalls += 1;
    stepCost += o.cost ?? 0;
  }
  return { inputTokens, outputTokens, tokens: total, cost: trace.cost ?? stepCost, modelCalls };
}

/** Input tokens of each model call in these traces: the floor approximates the always-on prompt. */
export function inputTokensPerCall(traces: Trace[]): number[] {
  return traces.flatMap((t) =>
    t.observations.filter((o) => o.type.toLowerCase() === "generation" && (o.usage?.input ?? 0) > 0).map((o) => o.usage!.input!),
  );
}

/** What GET /deployments/{id}/usage returns. Series are 30 days, oldest first, and the last element is today so far. */
export interface DeploymentUsageResponse {
  total_traces?: number;
  last_trace_at?: string;
  request_series?: number[];
  token_series?: number[];
  cost_series?: number[];
  cost_usd?: number;
  models?: { model: string; cost_usd: number }[];
}

export interface UsageSummary {
  /** Complete days averaged: the series without today. */
  days: number;
  requests: number;
  tokens: number;
  costUsd: number;
  requestsPerDay: number;
  tokensPerDay: number;
  costPerDay: number;
  tokensPerRequest?: number;
  costPerRequest?: number;
  /** Requests per day over the last 7 complete days against the 7 before. */
  trend?: { last7PerDay: number; prior7PerDay: number };
  /** From the insights rollup: input and output tokens per request over its complete days. */
  inputTokensPerRequest?: number;
  outputTokensPerRequest?: number;
  /** From the insights rollup: spend over its window and over the same span before it. */
  periodCostUsd?: number;
  priorPeriodCostUsd?: number;
  /** Gateway spend by model over the window, largest first. */
  models: { model: string; costUsd: number }[];
  lastTraceAt?: string;
}

export function summarizeUsage(raw: DeploymentUsageResponse): UsageSummary | null {
  const requests = numbers(raw.request_series);
  if (!requests.length) return null;
  const tokens = numbers(raw.token_series);
  const costs = numbers(raw.cost_series);
  const complete = (s: number[]) => (s.length > 1 ? s.slice(0, -1) : s);
  const days = complete(requests).length;
  const sum = (s: number[]) => s.reduce((a, b) => a + b, 0);
  const reqTotal = sum(complete(requests));
  const tokTotal = sum(complete(tokens));
  const costTotal = sum(complete(costs));
  const summary: UsageSummary = {
    days,
    requests: sum(requests),
    tokens: sum(tokens),
    costUsd: typeof raw.cost_usd === "number" ? raw.cost_usd : sum(costs),
    requestsPerDay: round(reqTotal / days, 1),
    tokensPerDay: Math.round(tokTotal / days),
    costPerDay: round(costTotal / days, 4),
    models: (raw.models ?? [])
      .filter((m) => typeof m?.model === "string" && typeof m.cost_usd === "number")
      .map((m) => ({ model: m.model, costUsd: round(m.cost_usd, 4) }))
      .sort((a, b) => b.costUsd - a.costUsd)
      .slice(0, 8),
    lastTraceAt: raw.last_trace_at || undefined,
  };
  if (reqTotal > 0) {
    summary.tokensPerRequest = Math.round(tokTotal / reqTotal);
    if (costTotal > 0) summary.costPerRequest = round(costTotal / reqTotal, 5);
  }
  const done = complete(requests);
  if (done.length >= 14) {
    summary.trend = { last7PerDay: round(sum(done.slice(-7)) / 7, 1), prior7PerDay: round(sum(done.slice(-14, -7)) / 7, 1) };
  }
  return summary;
}

/** What GET /deployments/{id}/insights returns. Only the daily series is used; the per-person rows stay out. */
export interface InsightsResponse {
  series?: { day?: string; cost_usd?: number; requests?: number; input_tokens?: number; output_tokens?: number; total_tokens?: number }[];
  total_cost?: number;
  prior_cost_usd?: number;
  days?: number;
}

/** Adds the rollup's input/output split and period-over-period spend to a usage summary. */
export function withInsights(summary: UsageSummary | null, raw: InsightsResponse): UsageSummary | null {
  if (!summary) return null;
  const series = Array.isArray(raw.series) ? raw.series : [];
  const requests = series.reduce((n, d) => n + (d.requests ?? 0), 0);
  const input = series.reduce((n, d) => n + (d.input_tokens ?? 0), 0);
  const output = series.reduce((n, d) => n + (d.output_tokens ?? 0), 0);
  const next = { ...summary };
  if (requests > 0 && input + output > 0) {
    next.inputTokensPerRequest = Math.round(input / requests);
    next.outputTokensPerRequest = Math.round(output / requests);
  }
  if (typeof raw.total_cost === "number") next.periodCostUsd = round(raw.total_cost, 4);
  if (typeof raw.prior_cost_usd === "number") next.priorPeriodCostUsd = round(raw.prior_cost_usd, 4);
  return next;
}

export interface Impact {
  traces: number;
  /** Share of the analyzed traces, 0 to 1. */
  share: number;
  tokens: number;
  cost: number;
  /** The share applied to the deployment's daily volume, when its usage was read. */
  estRequestsPerDay?: number;
  estCostPerDay?: number;
}

/** What a set of traces represents: its share of the sample, its tokens and spend, scaled to real volume when known. */
export function impactOf(traceIds: string[], byId: Map<string, Trace>, sampleSize: number, usage?: UsageSummary | null): Impact {
  let tokens = 0;
  let cost = 0;
  for (const id of traceIds) {
    const t = byId.get(id);
    if (!t) continue;
    const c = traceCost(t);
    tokens += c.tokens;
    cost += c.cost;
  }
  const share = sampleSize ? traceIds.length / sampleSize : 0;
  const impact: Impact = { traces: traceIds.length, share: round(share, 3), tokens, cost: round(cost, 4) };
  if (usage && usage.requestsPerDay > 0) {
    impact.estRequestsPerDay = round(share * usage.requestsPerDay, 1);
    const sampleCost = [...byId.values()].reduce((s, t) => s + traceCost(t).cost, 0);
    // Scale by this cluster's share of the sample's spend, since failing runs can cost more than their share of requests.
    if (usage.costPerDay > 0) impact.estCostPerDay = round((sampleCost > 0 ? cost / sampleCost : share) * usage.costPerDay, 4);
  }
  return impact;
}

export function percentile(values: number[], p: number): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function numbers(v: unknown): number[] {
  return Array.isArray(v) ? v.map((x) => (typeof x === "number" && Number.isFinite(x) ? x : 0)) : [];
}

function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
