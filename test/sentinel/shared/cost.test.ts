import { describe, expect, test } from "bun:test";
import { parseBundle } from "../../../src/sentinel/vendor/shared/bundle.ts";
import { impactOf, summarizeUsage, traceCost, withInsights } from "../../../src/sentinel/vendor/shared/cost.ts";
import { computeStats, flagTraces } from "../../../src/sentinel/vendor/shared/signals.ts";
import type { Trace } from "../../../src/sentinel/vendor/shared/types.ts";

function trace(id: string, calls: { input: number; output: number }[], cost?: number): Trace {
  return {
    id, name: "chat", timestamp: "2026-11-20T10:00:00Z", tags: [], scores: [], evaluators: [], detailed: true, cost,
    observations: calls.map((u, i) => ({ id: `${id}-g${i}`, type: "GENERATION", name: "chat", usage: { input: u.input, output: u.output, total: u.input + u.output } })),
  };
}

describe("trace cost", () => {
  test("the bundle keeps each step's token counts", () => {
    const [t] = parseBundle(JSON.stringify({
      trace: { trace_id: "t1", total_cost: 0.02 },
      observations: [
        { id: "g1", type: "GENERATION", name: "chat", usage: { input: 1200, output: 80, total: 1280, unit: "TOKENS" } },
        { id: "g2", type: "GENERATION", name: "chat", usage: { input_tokens: 1500, output_tokens: 40 } },
        { id: "s1", type: "TOOL", name: "lookup" },
      ],
    }));
    expect(t!.observations[0]!.usage).toEqual({ input: 1200, output: 80, total: 1280 });
    expect(t!.observations[2]!.usage).toBeUndefined();
    expect(traceCost(t!)).toEqual({ inputTokens: 2700, outputTokens: 120, tokens: 2820, cost: 0.02, modelCalls: 2 });
  });

  test("stats carry token totals, the always-on prompt floor, and flagged spend", () => {
    const traces = [trace("a", [{ input: 900, output: 50 }, { input: 1400, output: 60 }], 0.01), trace("b", [{ input: 950, output: 20 }], 0.002)];
    const stats = computeStats(traces, [{ traceId: "a", name: "chat", flags: [] }]);
    expect(stats).toMatchObject({ totalTokens: 3380, minInputTokensPerCall: 900, flaggedTokens: 2410, flaggedCost: 0.01 });
    expect(stats.totalCost).toBeCloseTo(0.012);
  });

  test("flags expensive traces by tokens once there are enough to compare", () => {
    const normal = Array.from({ length: 24 }, (_, i) => trace(`n${i}`, [{ input: 1000, output: 100 }]));
    const heavy = trace("heavy", Array.from({ length: 6 }, () => ({ input: 4000, output: 200 })));
    const flags = flagTraces([...normal, heavy]).find((f) => f.traceId === "heavy")?.flags ?? [];
    expect(flags.find((f) => f.kind === "expensive")?.key).toBe("tokens");
    expect(flagTraces(normal.slice(0, 5).concat(heavy)).some((f) => f.flags.some((x) => x.kind === "expensive"))).toBe(false);
  });

  test("falls back to cost when traces carry cost but no token counts, as the trace detail often does", () => {
    const normal = Array.from({ length: 24 }, (_, i) => trace(`n${i}`, [], 0.01));
    const pricey = trace("pricey", [], 0.2);
    const flag = flagTraces([...normal, pricey]).find((f) => f.traceId === "pricey")?.flags.find((f) => f.kind === "expensive");
    expect(flag).toMatchObject({ key: "cost", detail: "$0.2000, over $0.0300 (3x the median, at least the p95)" });
  });
});

describe("deployment usage", () => {
  const thirty = (f: (i: number) => number) => Array.from({ length: 30 }, (_, i) => f(i));

  test("averages complete days, leaving out today", () => {
    const u = summarizeUsage({
      request_series: thirty((i) => (i === 29 ? 5 : i >= 22 ? 200 : 100)),
      token_series: thirty(() => 10_000),
      cost_series: thirty(() => 0.5),
      cost_usd: 15,
      models: [{ model: "small", cost_usd: 1 }, { model: "big", cost_usd: 14 }],
    })!;
    expect(u.days).toBe(29);
    expect(u.requestsPerDay).toBeCloseTo((22 * 100 + 7 * 200) / 29, 1);
    expect(u.costPerDay).toBe(0.5);
    expect(u.trend).toEqual({ last7PerDay: 200, prior7PerDay: 100 });
    expect(u.models.map((m) => m.model)).toEqual(["big", "small"]);
    expect(u.costPerRequest).toBeGreaterThan(0);
  });

  test("adds input and output tokens per request, and period spend, from the insights rollup", () => {
    const base = summarizeUsage({ request_series: thirty(() => 10), token_series: thirty(() => 0), cost_series: thirty(() => 0) });
    const u = withInsights(base, {
      series: [{ requests: 10, input_tokens: 30_000, output_tokens: 2000 }, { requests: 30, input_tokens: 90_000, output_tokens: 6000 }],
      total_cost: 12.5, prior_cost_usd: 10,
    })!;
    expect(u).toMatchObject({ inputTokensPerRequest: 3000, outputTokensPerRequest: 200, periodCostUsd: 12.5, priorPeriodCostUsd: 10 });
    expect(withInsights(null, { series: [] })).toBeNull();
    expect(withInsights(base, { series: [] })!.inputTokensPerRequest).toBeUndefined();
  });

  test("is null without a request series", () => {
    expect(summarizeUsage({})).toBeNull();
  });

  test("scales a cluster to daily volume, by its share of traces and of spend", () => {
    const traces = [trace("x", [{ input: 5000, output: 500 }], 0.03), trace("y", [{ input: 1000, output: 100 }], 0.01), trace("z", [], 0.01), trace("w", [], 0.01)];
    const byId = new Map(traces.map((t) => [t.id, t]));
    const usage = summarizeUsage({ request_series: thirty(() => 400), cost_series: thirty(() => 6), token_series: thirty(() => 0) });
    expect(impactOf(["x"], byId, traces.length, usage)).toEqual({ traces: 1, share: 0.25, tokens: 5500, cost: 0.03, estRequestsPerDay: 100, estCostPerDay: 3 });
    expect(impactOf(["x"], byId, traces.length, null)).toEqual({ traces: 1, share: 0.25, tokens: 5500, cost: 0.03 });
  });
});
