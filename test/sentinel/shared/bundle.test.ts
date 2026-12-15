import { describe, expect, test } from "bun:test";
import { BundleError, parseBundle } from "../../../src/sentinel/vendor/shared/bundle.ts";
import { computeStats, flagTraces } from "../../../src/sentinel/vendor/shared/signals.ts";

const sample = await Bun.file(new URL("../fixtures/sample.jsonl", import.meta.url)).text();

describe("parseBundle", () => {
  test("reads JSONL of trace details and list entries", () => {
    const traces = parseBundle(sample);
    expect(traces.map((t) => t.id)).toEqual(["tr-ok-1", "tr-loop-2", "tr-claim-3", "tr-list-4"]);
    expect(traces[0]!.detailed).toBe(true);
    expect(traces[3]!.detailed).toBe(false);
    expect(traces[1]!.observations).toHaveLength(4);
    expect(traces[1]!.evaluators.map((e) => e.key)).toEqual(["unnecessary_tool_call", "user_sentiment"]);
  });

  test("reads a list response as printed by ast agent trace --json", () => {
    const list = JSON.stringify({ traces: [{ trace_id: "a", name: "x" }, { trace_id: "b", name: "y" }], total: 2 });
    expect(parseBundle(list).map((t) => t.id)).toEqual(["a", "b"]);
  });

  test("prefers a detailed copy over a list entry for the same trace", () => {
    const list = JSON.stringify({ trace_id: "tr-ok-1", name: "chat" });
    const traces = parseBundle(`${list}\n${sample}`);
    expect(traces.find((t) => t.id === "tr-ok-1")!.detailed).toBe(true);
  });

  test("names the bad line in invalid JSONL", () => {
    expect(() => parseBundle('{"trace_id":"a"}\nnot json')).toThrow(BundleError);
    expect(() => parseBundle('{"trace_id":"a"}\nnot json')).toThrow("Line 2");
  });

  test("lets a human review replace the evaluator's value", () => {
    const detail = {
      trace: { trace_id: "h1", name: "chat" },
      observations: [],
      scores: [],
      evaluation: {
        run: { evaluators: [{ key: "claim_grounding", status: "completed", value: "contradicted" }] },
        human_review: { outputs: [{ key: "claim_grounding", value: "grounded" }] },
      },
    };
    const traces = parseBundle(JSON.stringify(detail));
    expect(flagTraces(traces)).toEqual([]);
  });
});

describe("signals", () => {
  const traces = parseBundle(sample);
  const flagged = flagTraces(traces);
  const flagsOf = (id: string) => flagged.find((f) => f.traceId === id)?.flags.map((f) => `${f.kind}:${f.key}`) ?? [];

  test("leaves healthy traces unflagged", () => {
    expect(flagsOf("tr-ok-1")).toEqual([]);
    expect(flagsOf("tr-list-4")).toEqual([]);
  });

  test("flags tool errors, a tool loop, and failing evaluators", () => {
    const flags = flagsOf("tr-loop-2");
    expect(flags.filter((f) => f === "error:cancel_order")).toHaveLength(1);
    expect(flagged.find((f) => f.traceId === "tr-loop-2")!.flags[0]!.detail).toContain("(4 times)");
    expect(flags).toContain("tool_loop:cancel_order");
    expect(flags).toContain("evaluator:unnecessary_tool_call");
    expect(flags).toContain("evaluator:user_sentiment");
  });

  test("flags contradicted claims and thumbs-down feedback", () => {
    expect(flagsOf("tr-claim-3")).toEqual(["evaluator:claim_grounding", "negative_feedback:user_feedback"]);
  });

  test("summarizes evaluator values and flag counts", () => {
    const stats = computeStats(traces, flagged);
    expect(stats.traces).toBe(4);
    expect(stats.flagged).toBe(2);
    expect(stats.evaluatorValues.claim_grounding).toEqual({ grounded: 1, contradicted: 1 });
    expect(stats.flagsByKind.tool_loop).toBe(1);
  });
});
