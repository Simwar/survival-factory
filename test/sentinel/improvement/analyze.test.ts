import { afterAll, describe, expect, test } from "bun:test";
import { type Memory, runAnalysis } from "../../../src/sentinel/vendor/checks/improvement/analyze.ts";
import { Ledger } from "../../../src/sentinel/vendor/checks/improvement/ledger.ts";
import { parseBundle } from "../../../src/sentinel/vendor/shared/bundle.ts";
import { extractJson, llmConfigFromEnv } from "../../../src/sentinel/vendor/shared/llm.ts";
import { computeStats } from "../../../src/sentinel/vendor/shared/signals.ts";
import { Tracer, tracerFromEnv } from "../../../src/sentinel/vendor/shared/telemetry.ts";
import type { Analysis } from "../../../src/sentinel/vendor/checks/improvement/types.ts";

const sample = await Bun.file(new URL("../fixtures/sample.jsonl", import.meta.url)).text();

// A stand-in for the gateway's OpenAI-compatible API that answers by stage.
const requests: { system: string; user: string }[] = [];
const mock = { domainSkipsClusters: false };
const gateway = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as { messages: { role: string; content: string }[] };
    const system = body.messages[0]!.content;
    const user = body.messages[1]!.content;
    requests.push({ system, user });
    let reply: unknown;
    if (system.includes("group the failures")) {
      const known = user.match(/"issue_id": "(i-[\w-]+)"/)?.[1];
      reply = {
        clusters: [
          { issue_id: known ?? null, id: "c1", title: "Retries a tool with the same bad argument", kind: "procedure", severity: "high",
            description: "cancel_order fails 4 times identically.", root_cause: "No argument guidance.",
            trace_ids: ["tr-loop-2", "tr-invented"] },
          { id: "c2", title: "Answers contradict the policy tool", kind: "domain", severity: "high",
            description: "Says 90 days.", root_cause: "Prompt does not require quoting the tool.", trace_ids: ["tr-claim-3"] },
          { id: "c3", title: "Unsupported cluster", kind: "domain", severity: "low", description: "", trace_ids: ["nope"] },
        ],
        healthy_patterns: ["Short factual answers are grounded."],
      };
    } else if (system.includes("Your lens: PROCEDURE")) {
      reply = { proposals: [{ title: "Strip # from order IDs", cluster_ids: ["c1"], component: "tool_description",
        target: "cancel_order", change: "Say order_id is an integer.", suggested_text: "order_id: integer, digits only.",
        evidence_trace_ids: ["tr-loop-2"], expected_effect: "No tool loop.", confidence: "high", risks: "None." }] };
    } else if (system.includes("Your lens: DOMAIN") && mock.domainSkipsClusters && !user.includes("# YOUR TASK")) {
      reply = { proposals: [], no_change: [] };
    } else if (system.includes("Your lens: DOMAIN")) {
      reply = "```json\n" + JSON.stringify({ proposals: [{ title: "Quote the policy tool", cluster_ids: ["c2"],
        component: "system_prompt", change: "Require quoting get_policy.", suggested_text: "Quote get_policy verbatim.",
        evidence_trace_ids: ["tr-claim-3"], confidence: "medium" }, { title: "No evidence", change: "x",
        evidence_trace_ids: ["made-up"] }], no_change: [] }) + "\n```";
    } else {
      const candidates = JSON.parse(user.split("# CANDIDATE PROPOSALS\n\n")[1]!.split("\n\n# ")[0]!);
      reply = { summary: "Two fixes.", proposals: candidates, ...(user.includes("# STATE") ? { state_summary: "One issue is back." } : {}) };
    }
    const content = typeof reply === "string" ? reply : JSON.stringify(reply);
    return Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  },
});
afterAll(() => gateway.stop());

function emptyAnalysis(): Analysis {
  return {
    id: "a1", label: "test", createdAt: new Date().toISOString(), status: "running", progress: "",
    hasContext: false, stats: computeStats([], []), flagged: [], clusters: [], proposals: [], noChange: [],
    healthyPatterns: [], summary: "", notes: [], usage: { calls: 0, promptTokens: 0, completionTokens: 0 },
  };
}

describe("runAnalysis", () => {
  test("diagnoses, proposes with both lenses, composes, and drops invented evidence", async () => {
    const analysis = emptyAnalysis();
    const llm = { baseUrl: `http://localhost:${gateway.port}/v1`, apiKey: "test", model: "claude-sonnet-4-6" };
    await runAnalysis(analysis, parseBundle(sample), "SYSTEM PROMPT: be helpful", llm, () => {});

    expect(analysis.clusters.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(analysis.clusters[0]!.traceIds).toEqual(["tr-loop-2"]);
    expect(analysis.proposals.map((p) => p.title)).toEqual(["Strip # from order IDs", "Quote the policy tool"]);
    expect(analysis.proposals.map((p) => p.lens)).toEqual(["procedure", "domain"]);
    expect(analysis.summary).toBe("Two fixes.");
    expect(analysis.usage.calls).toBe(4);
    expect(requests[0]!.user).toContain("SYSTEM PROMPT: be helpful");
    expect(requests[0]!.user).toContain("CONTRAST TRACES");
  });

  test("asks again for clusters a proposer skipped, so every cluster ends with a fix or a reason", async () => {
    mock.domainSkipsClusters = true;
    try {
      const analysis = emptyAnalysis();
      const llm = { baseUrl: `http://localhost:${gateway.port}/v1`, apiKey: "test", model: "claude-sonnet-4-6" };
      const before = requests.length;
      await runAnalysis(analysis, parseBundle(sample), "", llm, () => {});

      const gapCall = requests.slice(before).find((r) => r.user.includes("# YOUR TASK"));
      expect(gapCall?.system).toContain("Your lens: DOMAIN");
      expect(gapCall?.user).toContain("Answers contradict the policy tool");
      expect(gapCall?.user).not.toContain("Retries a tool with the same bad argument");

      const fix = analysis.proposals.find((p) => p.clusterIds.includes("c2"));
      expect(fix).toMatchObject({ title: "Quote the policy tool", lens: "domain" });
      expect(analysis.proposals.map((p) => p.rank)).toEqual(analysis.proposals.map((_, i) => i + 1));
      for (const c of analysis.clusters) {
        const covered = analysis.proposals.some((p) => p.clusterIds.includes(c.id)) || analysis.noChange.some((n) => n.clusterId === c.id);
        expect(covered).toBe(true);
      }
    } finally {
      mock.domainSkipsClusters = false;
    }
  });

  test("gives the model usage numbers and computes each cluster's impact in code", async () => {
    const analysis = emptyAnalysis();
    analysis.deploymentUsage = {
      days: 29, requests: 2900, tokens: 2_900_000, costUsd: 29, requestsPerDay: 100, tokensPerDay: 100_000,
      costPerDay: 1, tokensPerRequest: 1000, costPerRequest: 0.01, models: [{ model: "claude-sonnet-4-6", costUsd: 29 }],
    };
    const llm = { baseUrl: `http://localhost:${gateway.port}/v1`, apiKey: "test", model: "claude-sonnet-4-6" };
    const before = requests.length;
    const traces = parseBundle(sample);
    await runAnalysis(analysis, traces, "", llm, () => {});

    const diagnose = requests.slice(before).find((r) => r.system.includes("group the failures"))!;
    expect(diagnose.user).toContain('"requests_per_day": 100');
    expect(diagnose.user).toContain('"flagged_cost_usd": 0.035');
    expect(diagnose.user).toContain("usage: $0.0300");
    expect(diagnose.user).not.toContain("0 tokens");
    const c1 = analysis.clusters.find((c) => c.id === "c1")!;
    expect(c1.impact).toMatchObject({ traces: 1, share: Math.round((1 / traces.length) * 1000) / 1000 });
    expect(c1.impact!.estRequestsPerDay).toBeCloseTo((1 / traces.length) * 100, 0);
    const propose = requests.slice(before).find((r) => r.system.includes("Your lens: PROCEDURE"))!;
    expect(propose.user).toContain('"estRequestsPerDay"');
  });

  test("matches clusters to the ledger's known issues and writes a state summary", async () => {
    const ledger = new Ledger(null);
    const llm = { baseUrl: `http://localhost:${gateway.port}/v1`, apiKey: "test", model: "claude-sonnet-4-6" };
    const memoryFor = (analysis: Analysis, traces: number): Memory => ({
      knownIssues: ledger.knownIssues("dep_1"),
      record: (clusters) => ledger.recordRun("dep_1", { id: analysis.id, at: new Date().toISOString(), build: "b1", traces, flagged: 2 }, clusters),
    });

    const first = emptyAnalysis();
    const traces = parseBundle(sample);
    await runAnalysis(first, traces, "", llm, () => {}, undefined, {}, memoryFor(first, traces.length));
    const loopIssue = first.clusters.find((c) => c.id === "c1")!.issueId!;
    expect(first.stateChanges!.new).toHaveLength(2);

    const before = requests.length;
    const second = { ...emptyAnalysis(), id: "a2" };
    await runAnalysis(second, traces, "", llm, () => {}, undefined, {}, memoryFor(second, traces.length));
    const diagnose = requests.slice(before).find((r) => r.system.includes("group the failures"))!;
    expect(diagnose.user).toContain("# KNOWN ISSUES (from earlier runs)");
    expect(second.clusters.find((c) => c.id === "c1")!.issueId).toBe(loopIssue);
    expect(second.stateChanges!.ongoing).toContain(loopIssue);
    expect(second.stateSummary).toBe("One issue is back.");
    expect(ledger.issues("dep_1")).toHaveLength(2);
  });

  test("shows only deterministic signals without a model", async () => {
    const analysis = emptyAnalysis();
    await runAnalysis(analysis, parseBundle(sample), "", null, () => {});
    expect(analysis.flagged.map((f) => f.traceId)).toEqual(["tr-loop-2", "tr-claim-3"]);
    expect(analysis.clusters).toEqual([]);
    expect(analysis.notes.join(" ")).toContain("No model is configured");
  });
});

describe("tracing", () => {
  test("records the run as one trace: signals, a generation per model call, and invented trace IDs as a warning", async () => {
    const posted: any[] = [];
    const tracer = new Tracer("http://collector:4318", "sentinel", true, (async (_url: string, init: RequestInit) => {
      posted.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch);
    const root = tracer.startTrace("analysis").input({ traces: 4 });
    const llm = { baseUrl: `http://localhost:${gateway.port}/v1`, apiKey: "test", model: "claude-sonnet-4-6" };

    await runAnalysis(emptyAnalysis(), parseBundle(sample), "", llm, () => {}, root);
    root.output({ done: true }).end();
    await tracer.flush();

    const spans = posted.flatMap((body) => body.resourceSpans[0].scopeSpans[0].spans);
    const attr = (span: any, key: string) => {
      const v = span.attributes.find((a: any) => a.key === key)?.value;
      return v?.stringValue ?? v?.intValue ?? v?.boolValue;
    };
    const byName = new Map(spans.map((s: any) => [s.name, s]));

    expect([...byName.keys()].sort()).toEqual(
      ["analysis", "compose", "diagnose", "propose_domain", "propose_procedure", "signals",
        "validate_compose", "validate_diagnose", "validate_propose"].sort(),
    );
    expect(new Set(spans.map((s: any) => s.traceId)).size).toBe(1);
    const rootSpan: any = byName.get("analysis");
    expect(rootSpan.parentSpanId).toBeUndefined();
    expect(spans.filter((s: any) => s !== rootSpan).every((s: any) => s.parentSpanId === rootSpan.spanId)).toBe(true);
    expect(attr(rootSpan, "langfuse.trace.input")).toBe('{"traces":4}');
    expect(attr(rootSpan, "langfuse.trace.output")).toBe('{"done":true}');

    const diagnose: any = byName.get("diagnose");
    expect(attr(diagnose, "langfuse.observation.type")).toBe("generation");
    expect(attr(diagnose, "gen_ai.request.model")).toBe("claude-sonnet-4-6");
    expect(attr(diagnose, "gen_ai.usage.input_tokens")).toBe("10");

    const invented: any = byName.get("validate_diagnose");
    expect(attr(invented, "langfuse.observation.level")).toBe("WARNING");
    expect(attr(invented, "improvement.invented_trace_ids")).toBe("2"); // tr-invented and nope

    const domain: any = byName.get("propose_domain");
    expect(attr(domain, "langfuse.observation.output")).toContain("Quote the policy tool");
  });

  test("sends nothing without an endpoint, and omits content when TRACE_CONTENT is false", async () => {
    const calls: unknown[] = [];
    const fetchSpy = (async (...args: unknown[]) => {
      calls.push(args);
      return new Response(null);
    }) as unknown as typeof fetch;
    const off = new Tracer(null, "sentinel", true, fetchSpy);
    off.startTrace("analysis").input({ secret: 1 }).end();
    await off.flush();
    expect(calls).toHaveLength(0);

    expect(tracerFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318", TRACE_CONTENT: "false" }).captureContent).toBe(false);
    expect(tracerFromEnv({}).enabled).toBe(false);
  });
});

describe("llm helpers", () => {
  test("extracts JSON from fenced and bare replies", () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Here: {"a":[1,2]} done')).toEqual({ a: [1, 2] });
  });

  // (Survival factory) The gateway goes through its Anthropic endpoint (test/llm.test.ts); the OpenAI-compatible
  // path is for an LLM_BASE_URL set by hand.
  test("reads an OpenAI-compatible base URL and key", () => {
    const cfg = llmConfigFromEnv({ LLM_BASE_URL: "https://gw.example/v1/", LLM_API_KEY: "k", MODEL_DEFAULT: "claude-opus-5-5" });
    expect(cfg).toEqual({ baseUrl: "https://gw.example/v1", apiKey: "k", model: "claude-opus-5-5" });
    expect(llmConfigFromEnv({})).toBeNull();
  });
});
