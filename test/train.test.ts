import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

// The release train against a fake GitHub (refs and merges), a fake survival timer and a fake Astropods API.
process.env.GITHUB_TOKEN = "test-token";
process.env.BOT_REPO = "owner/bot";
process.env.BOT_DEPLOYMENT_ID = "dep-1";
process.env.ASTRO_CLIENT_ID = "client";
process.env.ASTRO_CLIENT_SECRET = "secret";
process.env.BOT_TIMER_URL = "http://timer.test";
delete process.env.REDIS_URL;

type Pull = { number: number; title: string; state: "open" | "closed"; merged: boolean; body: string; conflict?: boolean };
const gh = {
  refs: new Map<string, string>(),
  pulls: new Map<number, Pull>(),
  issues: new Map<number, { state: string }>(),
  comments: [] as { number: number; body: string }[],
  mainUpdates: 0,
  moveMainDuringNextDeparture: false,
  staged: new Map<string, number[]>(), // staging branch -> pull requests merged into it
};
const world = { timer: "running", episodeId: 5, lastEpisode: 4, botStatus: "Running" };
let shaSeq = 0;
const sha = () => `sha${++shaSeq}`;

const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const raw = init?.body ? String(init.body) : "";
    const body = raw.startsWith("{") ? JSON.parse(raw) : undefined; // the token request is form-encoded
    const ok = (data: unknown, status = 200) => (status === 204 ? new Response(null, { status }) : Response.json(data, { status }));
    if (url.host === "timer.test") {
      if (url.pathname === "/survival/state") return ok({ state: world.timer, episodeId: world.episodeId, bot: "survivor", elapsedTicks: 100, maxTicks: 48000, playing: true });
      if (url.pathname === "/survival/results") return ok({ builds: [], results: [{ episode: world.lastEpisode, outcome: "died" }] });
    }
    if (url.host === "login.astropods.com") return ok({ access_token: "tok", expires_in: 300 });
    if (url.host === "astropods.com") return ok({ deployment: { id: "dep-1", status: world.botStatus, external_urls: [] } });
    const path = url.pathname.replace("/repos/owner/bot", "");
    let m: RegExpMatchArray | null;
    if (method === "GET" && (m = path.match(/^\/git\/ref\/heads\/(.+)$/))) return ok({ object: { sha: gh.refs.get(m[1]!) } });
    if (method === "POST" && path === "/git/refs") {
      const name = body.ref.replace("refs/heads/", "");
      gh.refs.set(name, body.sha);
      gh.staged.set(name, []);
      if (gh.moveMainDuringNextDeparture) {
        gh.refs.set("main", sha()); // someone pushed to main meanwhile
        gh.moveMainDuringNextDeparture = false;
      }
      return ok({}, 201);
    }
    if (method === "POST" && path === "/merges") {
      const p = [...gh.pulls.values()].find((x) => `head-${x.number}` === body.head)!;
      if (p.conflict) return ok({ message: "Merge conflict" }, 409);
      gh.refs.set(body.base, sha());
      gh.staged.get(body.base)!.push(p.number);
      return ok({ sha: gh.refs.get(body.base) }, 201);
    }
    if (method === "PATCH" && path === "/git/refs/heads/main") {
      const staging = [...gh.staged.keys()].find((k) => gh.refs.get(k) === body.sha)!;
      const base = gh.refs.get(staging + ":base");
      if (base && base !== gh.refs.get("main")) return ok({ message: "Update is not a fast forward" }, 422);
      gh.refs.set("main", body.sha);
      gh.mainUpdates++;
      for (const n of gh.staged.get(staging) ?? []) Object.assign(gh.pulls.get(n)!, { merged: true, state: "closed" }); // GitHub marks them merged
      return ok({});
    }
    if (method === "DELETE" && (m = path.match(/^\/git\/refs\/heads\/(.+)$/))) {
      gh.refs.delete(m[1]!);
      gh.refs.delete(`${m[1]}:base`);
      return ok(null, 204);
    }
    if (method === "GET" && (m = path.match(/^\/pulls\/(\d+)$/))) {
      const p = gh.pulls.get(Number(m[1]))!;
      return ok({ number: p.number, title: p.title, state: p.state, merged: p.merged, body: p.body, head: { sha: `head-${p.number}` }, mergeable_state: "clean", html_url: "", user: null, draft: false, created_at: "", labels: [] });
    }
    if (method === "GET" && path === "/pulls") return ok([...gh.pulls.values()].filter((p) => p.state === url.searchParams.get("state")).map((p) => ({ number: p.number, title: p.title, body: p.body, html_url: "", user: null, draft: false, created_at: "", merged_at: p.merged ? "2026-12-16T10:00:00Z" : null, merge_commit_sha: null, head: { sha: `head-${p.number}` }, labels: [], author_association: "COLLABORATOR" })));
    if (method === "GET" && path === "/issues") return ok([]);
    if (method === "GET" && (m = path.match(/^\/issues\/(\d+)$/))) return ok(gh.issues.get(Number(m[1])) ?? { state: "closed" });
    if (method === "PATCH" && (m = path.match(/^\/issues\/(\d+)$/))) {
      gh.issues.set(Number(m[1]), { state: body.state });
      return ok({});
    }
    if (method === "POST" && (m = path.match(/^\/issues\/(\d+)\/comments$/))) {
      gh.comments.push({ number: Number(m[1]), body: body.body });
      return ok({}, 201);
    }
    return ok({ message: `no fake for ${method} ${url}` }, 404);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const { trainTick, depart, queued, enqueue, trainStatus } = await import("../src/train");
const store = await import("../src/store"); // store.db, live: resetMemoryStore replaces it
const { forget } = await import("../src/memo");

const fresh = () => ["timer:state", "timer:results", "bot", "github:board"].forEach(forget);
let nextNumber = 50;
async function passedPull(opts: Partial<Pull> = {}) {
  const n = nextNumber++;
  gh.pulls.set(n, { number: n, title: `Fix ${n}`, state: "open", merged: false, body: `Fixes #${n + 1000}`, ...opts });
  gh.issues.set(n + 1000, { state: "open" });
  await store.db.putDecision(`pr:${n}`, { outcome: "passed", by: "vote", yes: 1, no: 0, threshold: 1, active: 1, at: new Date().toISOString(), status: "queued" });
  await enqueue(n);
  return n;
}

beforeEach(() => {
  store.resetMemoryStore();
  Object.assign(world, { timer: "running", episodeId: 5, lastEpisode: 4, botStatus: "Running" });
  gh.refs.clear();
  gh.refs.set("main", "sha0");
  gh.comments.length = 0;
  gh.mainUpdates = 0;
  fresh();
});

test("while an episode runs the train waits; when it ends, the queue ships as one push", async () => {
  const a = await passedPull();
  const b = await passedPull();
  expect(await trainTick()).toBeNull();
  expect((await trainStatus()).departs).toBe("when episode 5 ends");

  world.timer = "ended";
  fresh();
  const run = await trainTick();
  expect(run).toMatchObject({ trigger: "episode-end", afterEpisode: 4, shipped: [a, b], conflicts: [] });
  expect(gh.mainUpdates).toBe(1); // one push: one build, one redeploy
  expect(gh.pulls.get(a)!.merged && gh.pulls.get(b)!.merged).toBe(true);
  expect(await queued()).toEqual([]);
  expect((await store.db.decision(`pr:${a}`))?.status).toBe("done");
  const shipped = gh.comments.find((c) => c.number === a)!.body;
  expect(shipped).toMatch(new RegExp(`^\\*\\*Shipped\\*\\* by the \\[?Survival Factory\\S* together with #${b}, after episode 4 ended`));
  expect(gh.issues.get(a + 1000)!.state).toBe("closed"); // its "Fixes #" issue
  expect([...gh.refs.keys()].some((k) => k.startsWith("factory/release-"))).toBe(false); // the staging branch is gone
});

test("a pull request that conflicts is taken off the train and told why; the others ship", async () => {
  const a = await passedPull();
  const b = await passedPull({ conflict: true });
  world.timer = "resetting";
  const run = await trainTick();
  expect(run).toMatchObject({ shipped: [a], conflicts: [b] });
  expect(await store.db.decision(`pr:${b}`)).toMatchObject({ status: "failed", error: `It conflicts with main or with #${a}, which shipped first.` });
  expect(gh.comments.find((c) => c.number === b)!.body).toContain("**Not shipped**");
  expect(await queued()).toEqual([]);
});

test("when main moves while the train leaves, nothing ships and it leaves again next time", async () => {
  const a = await passedPull();
  world.timer = "ended";
  gh.moveMainDuringNextDeparture = true;
  // The fake refuses a non-fast-forward when the staging branch's base is no longer main's head.
  const realSet = gh.refs.set.bind(gh.refs);
  gh.refs.set = ((k: string, v: string) => {
    if (k.startsWith("factory/release-") && !gh.refs.has(`${k}:base`)) realSet(`${k}:base`, v);
    return realSet(k, v);
  }) as typeof gh.refs.set;
  const run = await trainTick();
  gh.refs.set = realSet;
  expect(run?.shipped).toEqual([]);
  expect(run?.error).toContain("main moved");
  expect(await queued()).toEqual([a]);
  expect(gh.mainUpdates).toBe(0);
  const again = await trainTick();
  expect(again?.shipped).toEqual([a]);
});

test("while the bot is paused the train waits: a paused deployment can't be redeployed", async () => {
  await passedPull();
  world.timer = "ended";
  world.botStatus = "Stopped";
  fresh();
  expect(await trainTick()).toBeNull();
  expect((await trainStatus()).departs).toContain("when the bot runs again");
});

test("an admin can ship now, mid-episode", async () => {
  const a = await passedPull();
  const run = await depart("admin");
  expect(run).toMatchObject({ trigger: "admin", shipped: [a] });
  expect(gh.comments.find((c) => c.number === a)!.body).toContain("when an admin shipped it");
});

test("a pull request merged or closed by hand leaves the queue without shipping", async () => {
  const a = await passedPull();
  gh.pulls.get(a)!.state = "closed";
  world.timer = "ended";
  expect(await trainTick()).toBeNull();
  expect(await queued()).toEqual([]);
  expect(gh.mainUpdates).toBe(0);
});

test("a pull request with new commits since its vote leaves the train, and its votes reset", async () => {
  const a = await passedPull();
  const d = await store.db.decision(`pr:${a}`);
  await store.db.putDecision(`pr:${a}`, { ...d!, sha: "an-older-commit" }); // the vote approved another commit
  await store.db.setVote(`pr:${a}`, "user-1", "yes");
  world.timer = "ended";
  expect(await trainTick()).toBeNull();
  expect(gh.mainUpdates).toBe(0);
  expect(await queued()).toEqual([]);
  expect(await store.db.decision(`pr:${a}`)).toBeNull();
  expect(await store.db.votes(`pr:${a}`)).toEqual({});
  expect(gh.comments.find((c) => c.number === a)!.body).toContain("new commits arrived after the vote passed");
});

test("a queued pull request superseded by a newer one for the same finding leaves the train", async () => {
  const older = await passedPull({ body: "Fixes #7777" });
  const newer = nextNumber++;
  gh.pulls.set(newer, { number: newer, title: "Better fix", state: "open", merged: false, body: "Fixes #7777" });
  world.timer = "ended";
  fresh();
  expect(await trainTick()).toBeNull();
  expect(await queued()).toEqual([]);
  expect((await store.db.decision(`pr:${older}`))?.error).toBe(`Superseded by #${newer}, which fixes the same finding.`);
  expect(gh.comments.find((c) => c.number === older)!.body).toContain(`#${newer} fixes the same finding`);
  expect(gh.mainUpdates).toBe(0);
});
