import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { ApiError, AstropodsClient, isAuthError } from "../../../src/sentinel/vendor/shared/astropods.ts";
import { summarizeUsage } from "../../../src/sentinel/vendor/shared/cost.ts";
import { pullTraces } from "../../../src/sentinel/vendor/shared/pull.ts";

const state = {
  validToken: "tok",
  traceCount: 150,
  evaluated: new Set(["t149"]),
  apiCalls: [] as string[],
  posted: [] as unknown[],
};

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.headers.get("authorization") !== `Bearer ${state.validToken}`) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    state.apiCalls.push(url.pathname + url.search);
    if (url.pathname === "/api/v1/companion/runs" && req.method === "POST") {
      state.posted.push(await req.json());
      return Response.json({ id: "run-1" });
    }
    if (url.pathname === "/api/v1/companion/runs") {
      return Response.json({ runs: [{ id: "run-0", status: "done", state: { format: "sentinel/v1", checks: {} } }] });
    }
    const list = url.pathname.match(/^\/api\/v1\/deployments\/dep_1\/observability\/traces$/);
    if (list) {
      const limit = Number(url.searchParams.get("limit"));
      const offset = Number(url.searchParams.get("offset"));
      const all = Array.from({ length: state.traceCount }, (_, i) => ({
        trace_id: `t${i}`,
        timestamp: `2026-11-10T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      }));
      return Response.json({ traces: all.slice(offset, offset + limit), total: all.length, limit, offset });
    }
    const detail = url.pathname.match(/^\/api\/v1\/deployments\/dep_1\/observability\/traces\/(t\d+)$/);
    if (detail) {
      return Response.json({
        trace: { trace_id: detail[1], name: "chat", timestamp: "2026-11-10T00:00:00Z" },
        observations: [
          { id: "o1", type: "TOOL", name: "lookup", level: "ERROR", status_message: "boom" },
          { id: "g1", type: "generation", name: "chat claude-sonnet-4-6" },
        ],
        scores: [],
      });
    }
    const observation = url.pathname.match(/^\/api\/v1\/deployments\/dep_1\/observability\/observations\/(\w+)$/);
    if (observation) {
      if (observation[1] === "o1") return Response.json({ id: "o1", input: { sku: "A-1" }, output: "lookup failed: 404" });
      return Response.json({
        id: "g1",
        input: [
          { role: "system", content: "You are the support bot. Quote the policy tool before answering." },
          { role: "user", content: "Where is my order?" },
        ],
        model_parameters: { tools: [{ type: "function", function: { name: "lookup", description: "Looks up an order." } }] },
      });
    }
    const evaluation = url.pathname.match(/^\/api\/v1\/deployments\/dep_1\/trace-evaluations\/(t\d+)$/);
    if (evaluation) {
      if (!state.evaluated.has(evaluation[1]!)) return Response.json({ error: "not found" }, { status: 404 });
      return Response.json({
        evaluation: { run: { evaluators: [{ key: "claim_grounding", status: "completed", value: "contradicted" }] } },
      });
    }
    if (url.pathname === "/api/v1/deployments/dep_1/usage") {
      return Response.json({ total_traces: 60, request_series: Array(30).fill(2), token_series: Array(30).fill(3000), cost_series: Array(30).fill(0.1), cost_usd: 3 });
    }
    if (url.pathname === "/api/v1/deployments/dep_1") {
      return Response.json({ deployment: { id: "dep_1", name: "support-bot", display_name: "Support bot" } });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  },
});
afterAll(() => server.stop());

const base = `http://localhost:${server.port}`;

function newClient(token = "tok") {
  return { client: new AstropodsClient(`${base}/api/v1`, token) };
}

beforeEach(() => {
  Object.assign(state, { validToken: "tok", traceCount: 150, apiCalls: [], posted: [] });
});

describe("pullTraces", () => {
  test("pages the list, keeps the newest up to max, and attaches evaluations where they exist", async () => {
    const { client } = newClient();
    const { traces } = await pullTraces(client, "dep_1", { start: "2026-11-01T00:00:00Z", end: "2026-11-10T00:00:00Z", max: 120 });

    expect(traces).toHaveLength(120);
    const ids = new Set(traces.map((t) => t.id));
    expect(ids.has("t149")).toBe(true);
    expect(ids.has("t29")).toBe(false);
    expect(traces.every((t) => t.detailed && t.observations.length === 2)).toBe(true);
    expect(traces.find((t) => t.id === "t149")!.evaluators.map((e) => e.value)).toEqual(["contradicted"]);
    expect(traces.find((t) => t.id === "t148")!.evaluators).toEqual([]);

    const listCalls = state.apiCalls.filter((c) => c.includes("/observability/traces?"));
    expect(listCalls).toHaveLength(2);
    expect(listCalls[0]).toContain("start_time=2026-11-01T00%3A00%3A00Z");
    expect(listCalls[0]).toContain("limit=100");
  });

  test("fills in tool steps' inputs and outputs, flagged traces first, and detects the prompt and tools", async () => {
    const { client } = newClient();
    const result = await pullTraces(client, "dep_1", { max: 60 });

    // Every trace's tool step has level ERROR, so all are flagged; 40 traces get their tool step read.
    expect(result.enrichedSteps).toBe(40);
    expect(result.failedSteps).toBe(0);
    const enriched = result.traces.filter((t) => t.observations.some((o) => o.type === "TOOL" && o.output === "lookup failed: 404"));
    expect(enriched).toHaveLength(40);
    expect(enriched[0]!.observations.find((o) => o.type === "TOOL")!.input).toEqual({ sku: "A-1" });

    expect(result.detected).toMatchObject({
      systemPrompt: "You are the support bot. Quote the policy tool before answering.",
      tools: [{ name: "lookup", description: "Looks up an order." }],
      observationId: "g1",
    });
    const observationCalls = state.apiCalls.filter((c) => c.includes("/observability/observations/"));
    expect(observationCalls.filter((c) => c.endsWith("/g1"))).toHaveLength(1);
  });
});

describe("getUsage", () => {
  test("reads the deployment's 30-day usage with the companion token", async () => {
    const { client } = newClient();
    const usage = summarizeUsage(await client.getUsage("dep_1"))!;
    expect(usage).toMatchObject({ days: 29, requestsPerDay: 2, tokensPerDay: 3000, costPerDay: 0.1, costUsd: 3 });
    expect(state.apiCalls).toContain("/api/v1/deployments/dep_1/usage");
  });
});

describe("the companion token", () => {
  test("reads earlier runs and posts a run with the bearer token", async () => {
    const { client } = newClient();
    const runs = await client.listCompanionRuns(1);
    expect(runs[0]).toMatchObject({ id: "run-0", state: { format: "sentinel/v1" } });
    expect(await client.postCompanionRun({ status: "skipped", started_at: "a", finished_at: "b", summary: "s", findings: [] })).toEqual({ id: "run-1" });
    expect(state.posted).toHaveLength(1);
    expect(state.apiCalls).toContain("/api/v1/companion/runs?limit=1");
  });

  test("a refused token is final: one attempt, and an auth error", async () => {
    const { client } = newClient("wrong");
    const error = await client.getDeployment("dep_1").catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(isAuthError(error), "a 401 reads as an auth error").toBe(true);
    expect(error.message).toBe("GET /deployments/dep_1 answered 401: unauthorized");
  });
});
