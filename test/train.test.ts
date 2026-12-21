import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

// The release train against a fake GitHub (refs and merges), a fake survival timer and a fake Astropods API.
process.env.GITHUB_TOKEN = "test-token";
process.env.BOT_REPO = "owner/bot";
process.env.BOT_DEPLOYMENT_ID = "dep-1";
process.env.ASTRO_CLIENT_ID = "client";
process.env.ASTRO_CLIENT_SECRET = "secret";
process.env.BOT_TIMER_URL = "http://timer.test";
process.env.TRAIN_GITHUB_WAIT_MS = "0";
delete process.env.REDIS_URL;

type Pull = { number: number; title: string; state: "open" | "closed"; merged: boolean; body: string; conflict?: boolean; ref?: string; byOwner?: boolean };
const gh = {
  refs: new Map<string, string>(),
  pulls: new Map<number, Pull>(),
  issues: new Map<number, { state: string }>(),
  comments: [] as { number: number; body: string }[],
  mainUpdates: 0,
  staged: new Map<string, number[]>(), // staging branch -> pull requests merged into it
  releases: [] as number[], // release pull requests the train opened
  refuseMerges: 0, // how many release merges GitHub refuses (a ruleset, say)
  notMergeableYet: 0, // how many release merges answer "not mergeable" while GitHub works it out
  markLag: 0, // how many reads of a shipped pull request still show it open
  pushDuringMerge: false, // another writer pushes to the staging branch right after the train's merge
  lagging: new Map<number, number>(),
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
      return ok({}, 201);
    }
    if (method === "POST" && path === "/merges") {
      const p = [...gh.pulls.values()].find((x) => `head-${x.number}` === body.head)!;
      if (p.conflict) return ok({ message: "Merge conflict" }, 409);
      const parent = gh.refs.get(body.base);
      const merged = sha();
      gh.refs.set(body.base, merged);
      gh.staged.get(body.base)!.push(p.number);
      if (gh.pushDuringMerge) gh.refs.set(body.base, `intruder-${sha()}`); // someone else pushes to the staging branch
      return ok({ sha: merged, parents: [{ sha: parent }, { sha: body.head }] }, 201);
    }
    if (method === "POST" && path === "/pulls") {
      // The train's release pull request, from its staging branch.
      const n = 900 + gh.releases.length;
      gh.releases.push(n);
      gh.pulls.set(n, { number: n, title: body.title, state: "open", merged: false, body: body.body, ref: body.head, byOwner: true });
      return ok({ number: n }, 201);
    }
    if (method === "PUT" && (m = path.match(/^\/pulls\/(\d+)\/merge$/))) {
      const release = gh.pulls.get(Number(m[1]))!;
      if (gh.notMergeableYet > 0) {
        gh.notMergeableYet--;
        return ok({ message: "Pull Request is not mergeable" }, 405);
      }
      if (gh.refuseMerges > 0) {
        gh.refuseMerges--;
        return ok({ message: "Repository rule violations found\n\nAt least 1 approving review is required by reviewers with write access." }, 405);
      }
      if (body.sha !== gh.refs.get(release.ref!)) return ok({ message: "Head branch was modified" }, 409);
      gh.refs.set("main", sha()); // a merge commit
      gh.mainUpdates++;
      Object.assign(release, { merged: true, state: "closed" });
      for (const n of gh.staged.get(release.ref!) ?? []) {
        if (gh.markLag) gh.lagging.set(n, gh.markLag); // GitHub notices a moment later
        else Object.assign(gh.pulls.get(n)!, { merged: true, state: "closed" });
      }
      return ok({ sha: gh.refs.get("main"), merged: true });
    }
    if (method === "PATCH" && (m = path.match(/^\/pulls\/(\d+)$/))) {
      Object.assign(gh.pulls.get(Number(m[1]))!, { state: body.state });
      return ok({});
    }
    if (method === "DELETE" && (m = path.match(/^\/git\/refs\/heads\/(.+)$/))) {
      gh.refs.delete(m[1]!);
      gh.refs.delete(`${m[1]}:base`);
      return ok(null, 204);
    }
    if (method === "GET" && (m = path.match(/^\/pulls\/(\d+)$/))) {
      const p = gh.pulls.get(Number(m[1]))!;
      const lag = gh.lagging.get(p.number);
      if (lag !== undefined) {
        if (lag <= 1) {
          gh.lagging.delete(p.number);
          Object.assign(p, { merged: true, state: "closed" });
        } else gh.lagging.set(p.number, lag - 1);
      }
      return ok({ number: p.number, title: p.title, state: p.state, merged: p.merged, body: p.body, head: { sha: `head-${p.number}`, ref: p.ref ?? `branch-${p.number}` }, mergeable_state: "clean", html_url: "", user: null, draft: false, created_at: "", labels: [] });
    }
    if (method === "GET" && path === "/pulls") return ok([...gh.pulls.values()].filter((p) => p.state === url.searchParams.get("state")).map((p) => ({ number: p.number, title: p.title, body: p.body, html_url: "", user: null, draft: false, created_at: "", merged_at: p.merged ? "2026-12-16T10:00:00Z" : null, merge_commit_sha: null, head: { sha: `head-${p.number}`, ref: p.ref ?? `branch-${p.number}` }, labels: [], author_association: p.byOwner ? "OWNER" : "COLLABORATOR" })));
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
const { board } = await import("../src/github");

const fresh = () => ["timer:state", "timer:results", "bot", "github:board"].forEach(forget);
let nextNumber = 50;
async function passedPull(opts: Partial<Pull> = {}) {
  const n = nextNumber++;
  gh.pulls.set(n, { number: n, title: `Fix ${n}`, state: "open", merged: false, body: `Fixes #${n + 1000}`, ...opts });
  gh.issues.set(n + 1000, { state: "open" });
  await store.db.putDecision(`pr:${n}`, { outcome: "passed", by: "vote", yes: 2, no: 0, threshold: 2, active: 1, sha: `head-${n}`, at: new Date().toISOString(), status: "queued" });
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
  gh.releases.length = 0;
  Object.assign(gh, { refuseMerges: 0, notMergeableYet: 0, markLag: 0, pushDuringMerge: false });
  gh.lagging.clear();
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
  // It went in through one release pull request, which the board never offers for a vote.
  expect(gh.releases).toHaveLength(1);
  expect(run!.release).toBe(gh.releases[0]);
  expect(shipped).toContain(`in #${gh.releases[0]} (`);
  expect(gh.pulls.get(gh.releases[0]!)).toMatchObject({ merged: true, title: `Release: #${a}, #${b}` });
  const b2 = (await board(true)).value!;
  expect(b2.merged.map((p) => p.number)).not.toContain(gh.releases[0]);
  expect(b2.merged.map((p) => p.number)).toEqual(expect.arrayContaining([a, b]));
});

test("a pull request merged or closed on GitHub leaves the train at the next check, while the episode runs", async () => {
  const a = await passedPull();
  const b = await passedPull();
  const c = await passedPull();
  expect(await trainTick()).toBeNull();
  Object.assign(gh.pulls.get(a)!, { merged: true, state: "closed" }); // an admin merged it by hand
  Object.assign(gh.pulls.get(b)!, { state: "closed" }); // and closed this one
  fresh(); // the board's next refresh
  expect(await trainTick()).toBeNull(); // the episode still runs: nothing leaves
  expect(await queued()).toEqual([c]);
  expect((await store.db.decision(`pr:${a}`))?.status).toBe("done");
  expect(await store.db.decision(`pr:${b}`)).toMatchObject({ status: "failed", error: "It was closed on GitHub before the train left." });
  expect((await store.db.decision(`pr:${c}`))?.status).toBe("queued");
  expect(gh.mainUpdates).toBe(0);
});

test("the train's release pull request is never up for a vote, nor counted as an outsider's", async () => {
  gh.pulls.set(990, { number: 990, title: "Release: #1", state: "open", merged: false, body: "", ref: "factory/release-1-abc", byOwner: true });
  const b = (await board(true)).value!;
  expect(b.pulls.map((p) => p.number)).not.toContain(990);
  expect(b.outside).toBe(0);
  gh.pulls.delete(990);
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

test("when GitHub refuses the release, nothing ships, it says why, and it waits before trying again", async () => {
  const a = await passedPull();
  world.timer = "ended";
  gh.refuseMerges = 1;
  const run = await trainTick();
  expect(run).toMatchObject({ shipped: [], conflicts: [] });
  expect(run?.error).toContain("Repository rule violations found");
  expect(Date.parse(run!.retryAt!)).toBeGreaterThan(Date.now() + 14 * 60_000);
  expect(await queued()).toEqual([a]);
  expect(gh.mainUpdates).toBe(0);
  expect(gh.pulls.get(gh.releases[0]!)!.state).toBe("closed"); // the release pull request doesn't stay open
  expect([...gh.refs.keys()].some((k) => k.startsWith("factory/release-"))).toBe(false);
  expect((await store.db.decision(`pr:${a}`))?.status).toBe("queued");
  expect(gh.comments.some((c) => c.number === a)).toBe(false); // nobody is told it shipped

  // It holds: the next checks don't open another release pull request.
  fresh();
  expect(await trainTick()).toBeNull();
  expect(gh.releases).toHaveLength(1);
  const status = await trainStatus();
  expect(status.departs).toMatch(/^after \d\d:\d\d UTC, when it tries again: GitHub refused the last try$/);
  expect(status.last?.error).toContain("Repository rule violations found");

  // An admin can still ship at once, and a shipped train ends the hold.
  const now = await depart("admin");
  expect(now?.shipped).toEqual([a]);
  fresh();
  expect((await trainStatus()).departs).not.toContain("refused");
});

test("after the hold, the train tries again on its own", async () => {
  process.env.TRAIN_RETRY_MIN = "0";
  try {
    const a = await passedPull();
    world.timer = "ended";
    gh.refuseMerges = 1;
    expect((await trainTick())?.error).toBeTruthy();
    fresh();
    expect((await trainTick())?.shipped).toEqual([a]);
  } finally {
    delete process.env.TRAIN_RETRY_MIN;
  }
});

test("while GitHub works out whether the release can merge, the train asks again", async () => {
  const a = await passedPull();
  world.timer = "ended";
  gh.notMergeableYet = 2;
  const run = await trainTick();
  expect(run?.shipped).toEqual([a]);
  expect(gh.releases).toHaveLength(1);
});

test("a shipped pull request GitHub marks merged a moment later stays merged, not closed", async () => {
  const a = await passedPull();
  world.timer = "ended";
  gh.markLag = 3;
  await trainTick();
  expect(gh.pulls.get(a)).toMatchObject({ merged: true });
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

test("a commit pushed to the staging branch by anyone else stops the departure: nothing unvoted ships", async () => {
  const a = await passedPull();
  world.timer = "ended";
  gh.pushDuringMerge = true;
  const run = await trainTick();
  expect(run?.error).toContain("the staging branch changed under the train");
  expect(run?.shipped).toEqual([]);
  expect(gh.mainUpdates).toBe(0);
  expect(gh.releases).toHaveLength(0); // no release pull request was opened
  expect(await queued()).toEqual([a]);
});

test("a decision that recorded no commit ships nothing: it fails closed", async () => {
  const a = await passedPull();
  const d = await store.db.decision(`pr:${a}`);
  await store.db.putDecision(`pr:${a}`, { ...d!, sha: undefined });
  world.timer = "ended";
  expect(await trainTick()).toBeNull();
  expect(gh.mainUpdates).toBe(0);
  expect(await queued()).toEqual([]);
  expect(gh.comments.find((c) => c.number === a)!.body).toContain("it recorded no commit");
});

test("each refusal in a row doubles the wait before the train tries again", async () => {
  await passedPull();
  world.timer = "ended";
  gh.refuseMerges = 3;
  const first = await depart("admin");
  const second = await depart("admin");
  const third = await depart("admin");
  const wait = (r: typeof first) => (Date.parse(r!.retryAt!) - Date.parse(r!.at)) / 60_000;
  expect(Math.round(wait(first))).toBe(15);
  expect(Math.round(wait(second))).toBe(30);
  expect(Math.round(wait(third))).toBe(60);
});

test("a vote that passes while the train leaves stays queued", async () => {
  const a = await passedPull();
  const b = nextNumber++;
  gh.pulls.set(b, { number: b, title: `Fix ${b}`, state: "open", merged: false, body: "" });
  world.timer = "ended";
  const leaving = depart("episode-end", 4);
  await enqueue(b); // passes while the train is on its way out
  const run = await leaving;
  expect(run?.shipped).toEqual([a]);
  expect(await queued()).toEqual([b]);
});
