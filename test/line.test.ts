import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

// A fake GitHub that keeps issues, pull requests, labels, comments and merges in memory.
process.env.GITHUB_TOKEN = "test-token";
process.env.BOT_REPO = "owner/bot";
process.env.TRUSTED_PR_AUTHORS = "coding-agent[bot]";
delete process.env.REDIS_URL;

type Issue = { number: number; title: string; labels: string[]; state: "open" | "closed"; reason?: string };
type Pull = { number: number; title: string; state: "open" | "closed"; merged: boolean; draft?: boolean; refuseMerge?: string; body?: string; bot?: boolean; outsider?: boolean; elsewhere?: boolean; head?: string };
const gh = {
  issues: new Map<number, Issue>(),
  pulls: new Map<number, Pull>(),
  comments: [] as { number: number; body: string }[],
  timeline: new Map<number, number[]>(), // issue -> pull requests that reference it
};

const realFetch = globalThis.fetch;
const fetches = { issues: 0 };
beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname.replace("/repos/owner/bot", "");
    const ok = (data: unknown, status = 200) => Response.json(data, { status });
    const issueJson = (i: Issue) => ({ number: i.number, title: i.title, body: `About ${i.title}.`, html_url: `https://github.com/owner/bot/issues/${i.number}`, user: { login: "sentinel" }, labels: i.labels.map((name) => ({ name })), created_at: "2026-12-15T10:00:00Z" });
    const pullJson = (p: Pull) => ({ number: p.number, title: p.title, body: p.body ?? `Fixes #${p.number + 1000}`, html_url: `https://github.com/owner/bot/pull/${p.number}`, user: { login: p.bot ? "coding-agent[bot]" : p.outsider ? "stranger" : "maintainer", type: p.bot ? "Bot" : "User" }, author_association: p.bot ? "NONE" : p.outsider ? "FIRST_TIME_CONTRIBUTOR" : "COLLABORATOR", draft: !!p.draft, created_at: "2026-12-15T11:00:00Z", merged_at: p.merged ? "2026-12-15T12:00:00Z" : null, merge_commit_sha: p.merged ? "abc" : null, head: { sha: p.head ?? "def" }, labels: [] });
    let m: RegExpMatchArray | null;

    if (method === "GET" && path === "/issues") fetches.issues++;
    if (method === "GET" && path === "/issues") return ok([...gh.issues.values()].filter((i) => i.state === "open" && i.labels.includes("finding")).map(issueJson));
    if (method === "GET" && path === "/pulls") {
      const state = url.searchParams.get("state");
      return ok([...gh.pulls.values()].filter((p) => p.state === state).map(pullJson));
    }
    if (method === "GET" && (m = path.match(/^\/issues\/(\d+)\/timeline$/))) {
      return ok((gh.timeline.get(Number(m[1])) ?? []).map((n) => {
        const p = gh.pulls.get(n)!;
        const { user, author_association } = pullJson(p);
        const repository_url = p.elsewhere ? "https://api.github.com/repos/someone/else" : "https://api.github.com/repos/owner/bot";
        return { event: "cross-referenced", source: { issue: { number: n, title: p.title, html_url: `https://github.com/owner/bot/pull/${n}`, state: p.state, draft: !!p.draft, pull_request: { merged_at: p.merged ? "2026-12-15T12:00:00Z" : null }, repository_url, user, author_association } } };
      }));
    }
    if (method === "GET" && (m = path.match(/^\/pulls\/(\d+)$/))) return ok({ ...pullJson(gh.pulls.get(Number(m[1]))!), mergeable_state: "clean" });
    if (method === "POST" && (m = path.match(/^\/issues\/(\d+)\/labels$/))) {
      gh.issues.get(Number(m[1]))!.labels.push(...body.labels);
      return ok([]);
    }
    if (method === "POST" && (m = path.match(/^\/issues\/(\d+)\/comments$/))) {
      gh.comments.push({ number: Number(m[1]), body: body.body });
      return ok({}, 201);
    }
    if (method === "PATCH" && (m = path.match(/^\/issues\/(\d+)$/))) {
      Object.assign(gh.issues.get(Number(m[1]))!, { state: body.state, reason: body.state_reason });
      return ok({});
    }
    if (method === "PATCH" && (m = path.match(/^\/pulls\/(\d+)$/))) {
      gh.pulls.get(Number(m[1]))!.state = body.state;
      return ok({});
    }
    if (method === "PUT" && (m = path.match(/^\/pulls\/(\d+)\/merge$/))) {
      const p = gh.pulls.get(Number(m[1]))!;
      if (p.refuseMerge) return ok({ message: p.refuseMerge }, 405);
      Object.assign(p, { merged: true, state: "closed" });
      return ok({ sha: "abc", merged: true, message: "Pull Request successfully merged" });
    }
    if (method === "POST" && path === "/labels") return ok({ message: "Validation Failed" }, 422);
    return ok({ message: `fake GitHub has no ${method} ${path}` }, 404);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const { line, vote, overrule, sweep, LineError } = await import("../src/line");
const store = await import("../src/store"); // store.db is replaced by each reset, so read it from the module
const { touch, resetMemoryStore } = store;
const { board } = await import("../src/github");
const { queued } = await import("../src/train");

const person = (n: number, admin = false) => ({ id: `user-${n}`, name: `Person ${n}`, admin });
let nextNumber = 100;

/** A fresh finding, a fresh pull request, and `active` people here now. */
async function setup(active: number) {
  const finding = nextNumber++;
  const pr = nextNumber++;
  gh.issues.set(finding, { number: finding, title: `Finding ${finding}`, labels: ["finding"], state: "open" });
  gh.pulls.set(pr, { number: pr, title: `Fix ${pr}`, state: "open", merged: false });
  for (let i = 0; i < active; i++) await touch(person(i));
  await board(true);
  return { finding, pr };
}

beforeEach(() => {
  gh.comments.length = 0;
  resetMemoryStore(); // each test sets its own number of active people
});

test("five active people: a finding needs two yes and more yes than no", async () => {
  const { finding } = await setup(5);
  let t = await vote(person(0), "finding", finding, "yes");
  expect(t).toMatchObject({ yes: 1, no: 0, threshold: 2, mine: "yes", decision: null });
  t = await vote(person(1), "finding", finding, "no");
  expect(t.decision).toBeNull(); // 1 yes, 1 no
  t = await vote(person(2), "finding", finding, "yes");
  expect(t.decision).toMatchObject({ outcome: "passed", by: "vote", yes: 2, no: 1, threshold: 2, status: "done" });
  expect(gh.issues.get(finding)!.labels).toContain("approved");
  expect(gh.comments.find((c) => c.number === finding)?.body).toMatch(/^\*\*Build it\*\*: approved in the \[?Survival Factory\S* by 2 yes to 1 no/);
});

test("the threshold follows the people here: it rises as they arrive and falls when they leave", async () => {
  const { finding } = await setup(6);
  expect((await line(null)).people).toMatchObject({ active: 6, activeMinutes: 10, threshold: 3 });
  await vote(person(0), "finding", finding, "yes");
  const t = await vote(person(1), "finding", finding, "yes");
  expect(t).toMatchObject({ yes: 2, threshold: 3, decision: null });

  // Four of them close the page: eleven minutes later they no longer count.
  for (let i = 2; i < 6; i++) await store.db.touch(person(i), Date.now() - 11 * 60_000);
  expect((await line(null)).people).toMatchObject({ active: 2, threshold: 2 });

  // The next re-check passes the finding that already had enough yes for the people still here.
  await sweep();
  const after = await line(null);
  expect(after.approved.find((i) => i.number === finding)?.tally.decision).toMatchObject({ outcome: "passed", yes: 2, threshold: 2, active: 2 });
  expect(gh.issues.get(finding)!.labels).toContain("approved");
});

test("a tie does not pass, and a changed or taken-back vote counts once", async () => {
  const { finding } = await setup(5);
  await vote(person(0), "finding", finding, "yes");
  await vote(person(1), "finding", finding, "no");
  await vote(person(0), "finding", finding, null); // takes it back
  let t = await vote(person(3), "finding", finding, "yes");
  expect(t).toMatchObject({ yes: 1, no: 1, decision: null });
  t = await vote(person(1), "finding", finding, "yes"); // changes no to yes
  expect(t).toMatchObject({ yes: 2, no: 0 });
  expect(t.decision?.outcome).toBe("passed");
});

test("one person alone never passes anything: it takes two yes however few are around", async () => {
  const { finding } = await setup(1);
  const t = await vote(person(0), "finding", finding, "yes");
  expect(t).toMatchObject({ yes: 1, threshold: 2, decision: null });
  expect((await vote(person(1), "finding", finding, "yes")).decision?.outcome).toBe("passed");
  expect(gh.comments.find((c) => c.number === finding)?.body).toContain("It needed 2 yes, the minimum (1 person here in the last 10 minutes)");
});

test("a decided finding takes no more votes, and moves to approved", async () => {
  const { finding } = await setup(1);
  await vote(person(1), "finding", finding, "yes");
  expect((await vote(person(0), "finding", finding, "yes")).decision?.outcome).toBe("passed");
  await expect(vote(person(2), "finding", finding, "yes")).rejects.toBeInstanceOf(LineError);
  const l = await line(person(0));
  expect(l.findings.map((f) => f.number)).not.toContain(finding);
  expect(l.approved.find((f) => f.number === finding)?.tally.decision?.status).toBe("done");
});

test("a pull request that passes goes on the release train once, even when votes race", async () => {
  const { pr } = await setup(2); // threshold 2: both votes
  const results = await Promise.all([vote(person(0), "pr", pr, "yes"), vote(person(1), "pr", pr, "yes")]);
  expect(results.every((t) => t.decision?.outcome === "passed")).toBe(true);
  const l = await line(person(0));
  expect(l.pulls.find((p) => p.number === pr)?.tally.decision?.status).toBe("queued");
  expect(gh.pulls.get(pr)!.merged).toBe(false); // merged later, when the episode ends (test/train.test.ts)
  expect(await queued()).toContain(pr);
  const notes = gh.comments.filter((c) => c.number === pr);
  expect(notes.length).toBe(1);
  expect(notes[0]!.body).toContain("**Ship it**: passed");
  expect(notes[0]!.body).toContain("together with any other pull request that passes before then");
  await expect(vote(person(2), "pr", pr, "no")).rejects.toMatchObject({ status: 409 });
});

test("an admin can pass a pull request onto the train, but not someone else", async () => {
  const { pr } = await setup(5);
  await expect(overrule(person(1), "pr", pr, "passed")).rejects.toMatchObject({ status: 403 });
  const d = await overrule(person(9, true), "pr", pr, "passed");
  expect(d).toMatchObject({ outcome: "passed", by: "admin", status: "queued" });
  expect(await queued()).toContain(pr);
});

test("an admin can reject a finding: labeled, commented and closed as not planned", async () => {
  const { finding } = await setup(5);
  await vote(person(0), "finding", finding, "yes");
  const d = await overrule(person(9, true), "finding", finding, "rejected");
  expect(d).toMatchObject({ outcome: "rejected", by: "admin", status: "done" });
  expect(gh.issues.get(finding)).toMatchObject({ state: "closed", reason: "not_planned" });
  expect(gh.issues.get(finding)!.labels).toContain("rejected");
  expect(gh.comments.find((c) => c.number === finding)?.body).toMatch(/rejected in the \[?Survival Factory\S* by an admin/);
});

test("votes only count on open findings and ready pull requests", async () => {
  await setup(1);
  await expect(vote(person(0), "finding", 99999, "yes")).rejects.toMatchObject({ status: 404 });
  const draft = nextNumber++;
  gh.pulls.set(draft, { number: draft, title: "Draft", state: "open", merged: false, draft: true });
  await expect(vote(person(0), "pr", draft, "yes")).rejects.toMatchObject({ status: 404 });
});

test("an approved finding links the pull request that references it, only the bot repository's own and trusted", async () => {
  const { finding } = await setup(1);
  await vote(person(0), "finding", finding, "yes");
  await vote(person(1), "finding", finding, "yes");
  const pr = nextNumber++;
  gh.pulls.set(pr, { number: pr, title: "Dig for stone", state: "open", merged: false, body: `Fixes #${finding}`, bot: true });
  const stranger = nextNumber++;
  gh.pulls.set(stranger, { number: stranger, title: "Click here", state: "closed", merged: false, outsider: true });
  const elsewhere = nextNumber++;
  gh.pulls.set(elsewhere, { number: elsewhere, title: "Mentioned elsewhere", state: "closed", merged: false, elsewhere: true });
  gh.timeline.set(finding, [pr, stranger, elsewhere]);
  await board(true);
  const l = await line(person(0));
  const f = l.approved.find((a) => a.number === finding)!;
  expect(f.linked).toEqual([{ number: pr, url: `https://github.com/owner/bot/pull/${pr}`, title: "Dig for stone", state: "open" }]);
  expect(l.pulls.find((p) => p.number === pr)?.byBot).toBe(true);
});

test("the coding agent's pull request that names no issue goes to the one approved finding waiting", async () => {
  for (const p of gh.pulls.values()) p.state = "closed"; // earlier tests' pull requests
  for (const i of gh.issues.values()) if (i.labels.includes("approved")) i.state = "closed";
  const { finding } = await setup(1);
  await vote(person(0), "finding", finding, "yes");
  await vote(person(1), "finding", finding, "yes");
  const pr = nextNumber++;
  gh.pulls.set(pr, { number: pr, title: "Teach digging", state: "open", merged: false, body: "Adds survival knowledge.", bot: true });
  await board(true);
  const l = await line(person(0));
  expect(l.approved.find((a) => a.number === finding)?.linked?.[0]).toMatchObject({ number: pr, state: "open" });
  expect(l.pulls.find((p) => p.number === pr)?.fixes).toEqual([finding]);
});

test("pull requests from outside contributors are left out and can't be voted on", async () => {
  await setup(1);
  const outside = nextNumber++;
  gh.pulls.set(outside, { number: outside, title: "Totally safe change", state: "open", merged: false, outsider: true });
  await board(true);
  const l = await line(person(0));
  expect(l.pulls.map((p) => p.number)).not.toContain(outside);
  expect(l.outside).toBeGreaterThanOrEqual(1);
  await expect(vote(person(0), "pr", outside, "yes")).rejects.toMatchObject({ status: 404 });
});

test("a passed pull request's decision records the commit it approved", async () => {
  const { pr } = await setup(1);
  await vote(person(1), "pr", pr, "yes");
  const t = await vote(person(0), "pr", pr, "yes");
  expect(t.decision?.sha).toBe("def"); // the fake's head commit
});

test("new commits on a pull request before it is decided start its votes again", async () => {
  const { pr } = await setup(5);
  await vote(person(0), "pr", pr, "yes");
  gh.pulls.get(pr)!.head = "new";
  await board(true);
  let t = await vote(person(1), "pr", pr, "yes"); // the first yes was for the old commit
  expect(t).toMatchObject({ yes: 1, decision: null });
  t = await vote(person(2), "pr", pr, "yes");
  expect(t.decision).toMatchObject({ outcome: "passed", sha: "new" });
});

test("the pull request's votes on the page start again too, when its commit changes", async () => {
  const { pr } = await setup(5);
  await vote(person(0), "pr", pr, "yes");
  expect((await line(person(0))).pulls.find((p) => p.number === pr)?.tally).toMatchObject({ yes: 1, mine: "yes" });
  gh.pulls.get(pr)!.head = "newer";
  await board(true);
  expect((await line(person(0))).pulls.find((p) => p.number === pr)?.tally).toMatchObject({ yes: 0, mine: null });
});

test("one person can't vote more than 20 times a minute", async () => {
  const { finding } = await setup(50);
  for (let i = 0; i < 20; i++) await vote(person(0), "finding", finding, i % 2 ? "yes" : null);
  await expect(vote(person(0), "finding", finding, "yes")).rejects.toMatchObject({ status: 429 });
  expect((await vote(person(1), "finding", finding, "yes")).yes).toBe(2); // the 20th vote, a yes, still counts
});

test("votes on numbers that aren't on the board reload it at most once every 30 seconds", async () => {
  await setup(1);
  const before = fetches.issues;
  await expect(vote(person(0), "finding", 99998, "yes")).rejects.toMatchObject({ status: 404 });
  await expect(vote(person(0), "finding", 99997, "yes")).rejects.toMatchObject({ status: 404 });
  await expect(vote(person(0), "pr", 99996, "yes")).rejects.toMatchObject({ status: 404 });
  expect(fetches.issues - before).toBeLessThanOrEqual(1);
});

test("two pull requests for one finding: only the newest is up for a vote", async () => {
  const { finding } = await setup(1);
  const older = nextNumber++;
  const newer = nextNumber++;
  gh.pulls.set(older, { number: older, title: "Fix it", state: "open", merged: false, bot: true, body: `Fixes #${finding}` });
  gh.pulls.set(newer, { number: newer, title: "Fix it again", state: "open", merged: false, bot: true, body: `Fixes #${finding}` });
  await board(true);
  const l = await line(person(0));
  expect(l.pulls.map((p) => p.number)).toContain(newer);
  expect(l.pulls.map((p) => p.number)).not.toContain(older);
  expect(l.superseded).toContainEqual({ number: older, url: `https://github.com/owner/bot/pull/${older}`, by: newer });
  await expect(vote(person(0), "pr", older, "yes")).rejects.toMatchObject({ status: 404 });
});
