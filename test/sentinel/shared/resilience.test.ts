import { describe, expect, test } from "bun:test";
import { ApiError, AstropodsClient, type RetryPolicy } from "../../../src/sentinel/vendor/shared/astropods.ts";
import { pullTraces } from "../../../src/sentinel/vendor/shared/pull.ts";

function noWait(retries = 3): RetryPolicy & { waits: number[] } {
  const waits: number[] = [];
  return { delaysMs: Array.from({ length: retries }, (_, i) => 1000 * (i + 1)), sleep: async (ms) => void waits.push(ms), waits };
}

type Handler = (url: URL, attempt: number) => Response | Promise<Response>;

function clientWith(handler: Handler, retry = noWait()) {
  const attempts = new Map<string, number>();
  const fetchImpl = (async (input: string | URL) => {
    const url = new URL(String(input));
    const n = (attempts.get(url.pathname) ?? 0) + 1;
    attempts.set(url.pathname, n);
    return handler(url, n);
  }) as unknown as typeof fetch;
  const client = new AstropodsClient("http://api.test", "tok", fetchImpl, retry);
  return { client, attempts, retry };
}

const GATEWAY_PAGE = '<!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->';

describe("AstropodsClient retries", () => {
  test("a 502 then a success returns the data after one wait", async () => {
    const { client, attempts, retry } = clientWith((_url, n) => (n === 1 ? new Response(GATEWAY_PAGE, { status: 502 }) : Response.json({ deployment: { id: "dep_1" } })));
    expect(await client.getDeployment("dep_1")).toMatchObject({ id: "dep_1" });
    expect(attempts.get("/deployments/dep_1")).toBe(2);
    expect(retry.waits.length).toBe(1);
  });

  test("a 404 is not retried", async () => {
    const { client, attempts } = clientWith(() => Response.json({ error: "deployment not found" }, { status: 404 }));
    const error = await client.getDeployment("dep_1").catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toBe("GET /deployments/dep_1 answered 404: deployment not found");
    expect(attempts.get("/deployments/dep_1")).toBe(1);
  });

  test("gives up after the last retry and names the attempts, without the gateway's HTML", async () => {
    const { client, attempts } = clientWith(() => new Response(GATEWAY_PAGE, { status: 502 }));
    const error = await client.getDeployment("dep_1").catch((e) => e);
    expect(error.message).toBe("GET /deployments/dep_1 answered 502 (after 4 attempts)");
    expect(attempts.get("/deployments/dep_1")).toBe(4);
  });

  test("waits as long as Retry-After says, capped at 30 seconds", async () => {
    const { client, retry } = clientWith((_url, n) =>
      n === 1 ? new Response("", { status: 429, headers: { "retry-after": "5" } }) : n === 2 ? new Response("", { status: 429, headers: { "retry-after": "600" } }) : Response.json({ deployment: { id: "dep_1" } }),
    );
    await client.getDeployment("dep_1");
    expect(retry.waits).toEqual([5000, 30000]);
  });

  test("a dropped connection is retried", async () => {
    const { client, attempts } = clientWith((_url, n) => {
      if (n === 1) throw new TypeError("fetch failed");
      return Response.json({ deployment: { id: "dep_1" } });
    });
    expect(await client.getDeployment("dep_1")).toMatchObject({ id: "dep_1" });
    expect(attempts.get("/deployments/dep_1")).toBe(2);
  });

  test("a trace with no evaluation still reads as null, without retries", async () => {
    const { client, attempts } = clientWith(() => Response.json({ error: "not found" }, { status: 404 }));
    expect(await client.getTraceEvaluation("dep_1", "a")).toBeNull();
    expect(attempts.get("/deployments/dep_1/trace-evaluations/a")).toBe(1);
  });
});

describe("pullTraces with unreadable traces", () => {
  const window = { start: "2026-11-01T00:00:00Z", end: "2026-11-10T00:00:00Z", max: 10 };
  const listed = (ids: string[]) => Response.json({ traces: ids.map((id, i) => ({ trace_id: id, timestamp: `2026-11-0${i + 1}T00:00:00Z` })) });
  const detail = (id: string) => Response.json({ trace: { trace_id: id, timestamp: "2026-11-05T00:00:00Z" }, observations: [] });
  const notFound = () => Response.json({ error: "not found" }, { status: 404 });

  test("skips a trace whose detail fails after retries and counts it", async () => {
    const { client } = clientWith((url) => {
      if (url.pathname.endsWith("/observability/traces")) return listed(["a", "b", "c"]);
      const id = url.pathname.split("/").pop()!;
      if (url.pathname.includes("/observability/traces/")) return id === "b" ? new Response("", { status: 503 }) : detail(id);
      return notFound();
    }, noWait(1));
    const result = await pullTraces(client, "dep_1", window);
    expect(result.traces.map((t) => t.id).sort()).toEqual(["a", "c"]);
    expect(result.failedTraces).toBe(1);
  });

  test("skips a trace whose evaluation fails after retries and counts it", async () => {
    const { client } = clientWith((url) => {
      if (url.pathname.endsWith("/observability/traces")) return listed(["a", "b", "c"]);
      const id = url.pathname.split("/").pop()!;
      if (url.pathname.includes("/observability/traces/")) return detail(id);
      if (url.pathname.includes("/trace-evaluations/") && id === "c") return new Response(GATEWAY_PAGE, { status: 502 });
      return notFound();
    }, noWait(1));
    const result = await pullTraces(client, "dep_1", window);
    expect(result.traces.map((t) => t.id).sort()).toEqual(["a", "b"]);
    expect(result.failedTraces).toBe(1);
  });

  test("fails the run when most traces can't be read", async () => {
    const { client } = clientWith((url) => {
      if (url.pathname.endsWith("/observability/traces")) return listed(["a", "b", "c"]);
      const id = url.pathname.split("/").pop()!;
      if (url.pathname.includes("/observability/traces/")) return id === "a" ? detail(id) : new Response(GATEWAY_PAGE, { status: 502 });
      return notFound();
    }, noWait(1));
    const error = await pullTraces(client, "dep_1", window).catch((e) => e);
    expect(error.message).toMatch(
      /^2 of 3 traces couldn't be read from Astropods\. The last error: GET \/deployments\/dep_1\/observability\/traces\/[bc] answered 502 \(after 2 attempts\)$/,
    );
  });

  test("fails the run when a listing page still fails after retries", async () => {
    const { client, attempts } = clientWith((url) => (url.pathname.endsWith("/observability/traces") ? new Response(GATEWAY_PAGE, { status: 502 }) : notFound()), noWait(2));
    const error = await pullTraces(client, "dep_1", window).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toBe("GET /deployments/dep_1/observability/traces answered 502 (after 3 attempts)");
    expect(attempts.get("/deployments/dep_1/observability/traces")).toBe(3);
  });
});
