import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

// The runner's own logic, with the improvement check stubbed and a fake GitHub and Astropods.
process.env.GITHUB_TOKEN = "test-token";
process.env.BOT_REPO = "owner/bot";
process.env.BOT_DEPLOYMENT_ID = "dep-1";
process.env.ASTRO_CLIENT_ID = "client";
process.env.ASTRO_CLIENT_SECRET = "secret";
process.env.SENTINEL_MAX_NEW_ISSUES = "2";
process.env.SENTINEL_MAX_OPEN_FINDINGS = "3";
process.env.FACTORY_URL = "https://factory.example";
delete process.env.REDIS_URL;
delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

type Finding = { title: string; severity: "fail" | "warn" | "info"; why: string; traces?: string[]; prompt?: string; fingerprint?: string };
let nextFindings: Finding[] = [];
let checkRuns = 0;
const fakeCheck = {
  name: "improvement" as const,
  stateOf: (raw: unknown) => raw as never,
  trimState: (s: never) => s,
  run: async (_ctx: unknown, state: { n?: number } | undefined) => {
    checkRuns++;
    return { status: "done" as const, summary: "Found some issues.", traces: 7, findings: nextFindings, notes: [], usage: { calls: 2, promptTokens: 100, completionTokens: 50 }, state: { format: "midcourse-companion/v1", n: (state?.n ?? 0) + 1 } as never };
  },
};

const issues: { number: number; title: string; body: string; labels: string[]; state?: string; stateReason?: string }[] = [];
let dropLabels = false; // GitHub drops labels on create when the token cannot label
let refuseLabels = false; // and the labels endpoint answers 403
const comments: { number: number; body: string }[] = [];
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body && typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : undefined;
    if (url.host === "login.astropods.com") return Response.json({ access_token: "tok", expires_in: 300 });
    if (url.host === "astropods.com" && url.pathname.endsWith("/deployments/dep-1")) return Response.json({ deployment: { id: "dep-1", name: "bot", build_id: "b1" } });
    const path = url.pathname.replace("/repos/owner/bot", "");
    if (method === "POST" && path === "/issues") {
      const issue = { number: 100 + issues.length, title: body.title, body: body.body, labels: dropLabels ? [] : body.labels };
      issues.push(issue);
      return Response.json({ number: issue.number, html_url: `https://github.com/owner/bot/issues/${issue.number}`, labels: issue.labels.map((name: string) => ({ name })) }, { status: 201 });
    }
    if (method === "GET" && url.pathname === "/user") return Response.json({ login: "factory-bot" });
    if (method === "GET" && path === "/issues") {
      const wanted = url.searchParams.get("state") ?? "open";
      return Response.json(
        issues
          .filter((i) => wanted === "all" || (i.state ?? "open") === wanted)
          .map((i) => ({ ...i, state: i.state ?? "open", state_reason: i.stateReason ?? null, labels: i.labels.map((name) => ({ name })), html_url: "", user: null, created_at: "" })),
      );
    }
    if (method === "GET" && path === "/pulls") return Response.json([]);
    const l = path.match(/^\/issues\/(\d+)\/labels$/);
    if (method === "POST" && l && refuseLabels) return Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
    if (method === "POST" && l) {
      issues.find((i) => i.number === Number(l[1]))!.labels.push(...body.labels);
      return Response.json([]);
    }
    const m = path.match(/^\/issues\/(\d+)\/comments$/);
    if (method === "POST" && m) {
      comments.push({ number: Number(m[1]), body: body.body });
      return Response.json({}, { status: 201 });
    }
    return Response.json({ message: `no fake for ${method} ${url}` }, { status: 404 });
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const { runSentinel: realRun, sentinelStatus, investigate: realInvestigate } = await import("../src/sentinel/run");
const investigate = (note: string) => realInvestigate({ from: new Date(Date.now() - 15 * 60_000), note }, fakeCheck as never);
const runSentinel = (trigger: "schedule" | "admin") => realRun(trigger, fakeCheck as never);
const { resetMemoryStore } = await import("../src/store");

const finding = (n: number, severity: Finding["severity"] = "warn"): Finding => ({
  title: `Issue ${n}`,
  severity,
  why: `The bot does thing ${n} wrong.`,
  traces: ["t1", "t2"],
  prompt: `Change the prompt for ${n}.`,
  fingerprint: `improvement:issue:${n}`,
});

beforeEach(() => {
  resetMemoryStore();
  issues.length = 0;
  comments.length = 0;
});

test("new findings become issues labeled finding, with the evidence, the fix prompt and a fingerprint marker", async () => {
  nextFindings = [finding(1, "fail")];
  const run = await runSentinel("admin");
  expect(run).toMatchObject({ status: "done", traces: 7, findings: 1, trigger: "admin" });
  expect(run.filed).toEqual([{ number: 100, title: "Issue 1", url: "https://github.com/owner/bot/issues/100" }]);
  const issue = issues[0]!;
  expect(issue.labels).toEqual(["finding"]);
  expect(issue.body).toContain("The bot does thing 1 wrong.");
  expect(issue.body).toContain("**Severity:** high");
  expect(issue.body).toContain("`t1`, `t2`");
  expect(issue.body).toContain("<summary>Fix prompt for a coding agent</summary>\n\nChange the prompt for 1.");
  expect(issue.body).toContain("[Survival Factory](https://factory.example)");
  expect(issue.body).toContain("<!-- sentinel-fingerprint: improvement:issue:1 -->");
});

test("labels GitHub drops on create are added afterwards", async () => {
  dropLabels = true;
  nextFindings = [finding(9)];
  await runSentinel("schedule");
  dropLabels = false;
  expect(issues[0]!.labels).toEqual(["finding"]);
});

test("an issue whose label is refused is still recorded, noted, and not filed again", async () => {
  dropLabels = refuseLabels = true;
  nextFindings = [finding(8)];
  const run = await runSentinel("schedule");
  expect(run.status).toBe("done");
  expect(run.filed.map((f) => f.number)).toEqual([100]);
  expect(run.notes[0]).toContain("#100 has no finding label");
  resetMemoryStore(); // even with Redis empty, its marker on GitHub stops a second copy
  await runSentinel("schedule");
  dropLabels = refuseLabels = false;
  expect(issues.length).toBe(1);
});

test("a finding filed before is not filed again, even after Redis forgets", async () => {
  nextFindings = [finding(1)];
  await runSentinel("schedule");
  expect(issues.length).toBe(1);
  await runSentinel("schedule");
  expect(issues.length).toBe(1);
  resetMemoryStore(); // the saved fingerprints are gone; the marker in the issue still counts
  await runSentinel("schedule");
  expect(issues.length).toBe(1);
});

test("at most SENTINEL_MAX_NEW_ISSUES per run; the rest wait for the next run", async () => {
  nextFindings = [finding(1), finding(2), finding(3)];
  expect((await runSentinel("schedule")).filed.length).toBe(2);
  expect((await runSentinel("schedule")).filed.map((f) => f.title)).toEqual(["Issue 3"]);
});

test("a resolved finding gets one comment on its issue", async () => {
  nextFindings = [finding(4)];
  await runSentinel("schedule");
  nextFindings = [{ title: "Issue 4", severity: "info", why: "Resolved: not seen in the last two runs.", fingerprint: "improvement:issue:4" }];
  await runSentinel("schedule");
  await runSentinel("schedule");
  expect(comments.length).toBe(1);
  expect(comments[0]).toMatchObject({ number: 100 });
  expect(comments[0]!.body).toContain("has not seen this in its last two runs");
});

test("runs are recorded, newest first, and a second call during a run joins it", async () => {
  nextFindings = [];
  const before = checkRuns;
  const [a, b] = await Promise.all([runSentinel("schedule"), runSentinel("admin")]);
  expect(a).toBe(b);
  expect(checkRuns - before).toBe(1);
  const status = await sentinelStatus();
  expect(status.enabled).toBe(true);
  expect(status.runs[0]).toMatchObject({ status: "done", summary: "Found some issues." });
});

test("no new findings while the limit already waits for a vote; the run says why", async () => {
  nextFindings = [finding(20), finding(21)];
  await runSentinel("schedule"); // files 2 (two per run)
  nextFindings = [finding(22)];
  await runSentinel("schedule"); // 2 waiting, limit 3: files 1
  expect(issues.length).toBe(3);
  nextFindings = [finding(23)];
  // 3 waiting: a scheduled run doesn't even call the model, since it couldn't file anything.
  const before = checkRuns;
  const skipped = await runSentinel("schedule");
  expect(checkRuns).toBe(before);
  expect(skipped).toMatchObject({ status: "skipped", filed: [] });
  expect(skipped.summary).toBe("3 findings are waiting for a vote (the limit is 3), so the sentinel waits until votes make room.");
  // An admin's run still goes, and says why it filed nothing.
  const run = await runSentinel("admin");
  expect(checkRuns).toBe(before + 1);
  expect(run.filed).toEqual([]);
  expect(issues.length).toBe(3);
  expect(run.notes[0]).toContain("3 findings are waiting for a vote and the limit is 3, so none of the 1 new ones were filed");
});

test("a finding closed in a cleanup is filed again if it keeps happening; a rejected one is not", async () => {
  nextFindings = [finding(40), finding(41)];
  await runSentinel("schedule");
  expect(issues.length).toBe(2);
  Object.assign(issues[0]!, { state: "closed", stateReason: "not_planned" }); // cleaned up
  Object.assign(issues[1]!, { state: "closed", stateReason: "not_planned", labels: ["finding", "rejected"] }); // rejected by a vote
  const run = await runSentinel("schedule");
  expect(run.filed.map((f) => f.title)).toEqual(["Issue 40"]);
  expect(issues.length).toBe(3);
});

test("a flagged moment files its finding with the flag note on top", async () => {
  nextFindings = [finding(50)];
  const r = await investigate("**Flagged by 2 elves** in the Survival Factory, episode 7 at 3:10: Stuck ×2.");
  expect(r).toMatchObject({ status: "filed", issue: 100 });
  expect(issues[0]!.body.startsWith("**Flagged by 2 elves**")).toBe(true);
  expect(issues[0]!.labels).toEqual(["finding"]);
});

test("a flagged moment that matches an open finding comments on it instead", async () => {
  nextFindings = [finding(51)];
  await runSentinel("schedule"); // files #100
  const r = await investigate("**Flagged by 3 elves** in episode 8.");
  expect(r).toMatchObject({ status: "matched", issue: 100 });
  expect(issues.length).toBe(1);
  expect(comments.find((c) => c.number === 100)?.body).toContain("The sentinel matched the moment to this finding.");
});

test("a flagged moment finds nothing, or waits for room on a full board", async () => {
  nextFindings = [];
  expect((await investigate("note")).status).toBe("nothing");
  nextFindings = [finding(52), finding(53)];
  await runSentinel("schedule");
  nextFindings = [finding(54)];
  await runSentinel("schedule"); // 3 waiting: the limit in this file
  nextFindings = [finding(55)];
  expect((await investigate("note")).status).toBe("full");
});
