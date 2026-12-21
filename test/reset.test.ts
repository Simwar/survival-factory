import { afterAll, beforeAll, expect, test } from "bun:test";

// A fresh start against a fake survival timer and a fake Astropods API.
process.env.GITHUB_TOKEN = "test-token";
process.env.BOT_REPO = "owner/bot";
process.env.BOT_DEPLOYMENT_ID = "dep-1";
process.env.ASTRO_CLIENT_ID = "client";
process.env.ASTRO_CLIENT_SECRET = "secret";
process.env.BOT_TIMER_URL = "http://timer.test";
process.env.TIMER_ADMIN_PASSWORD = "pw";
delete process.env.REDIS_URL;

const world = { botStatus: "Stopped", results: [] as { episode: number; outcome: string }[], timerUp: true, clears: 0 };

const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const ok = (data: unknown, status = 200) => Response.json(data, { status });
    if (url.host === "login.astropods.com") return ok({ access_token: "tok", expires_in: 300 });
    if (url.host === "astropods.com") return ok({ deployment: { id: "dep-1", status: world.botStatus, external_urls: [] } });
    if (url.host === "timer.test") {
      if (!world.timerUp) return ok({ error: "down" }, 503);
      if (url.pathname === "/survival/results") return ok({ builds: world.results.length ? [{ build: "b1", episodes: world.results.length }] : [], results: world.results });
      if (method === "POST" && url.pathname === "/auth/login") return ok({ token: "t" });
      if (method === "POST" && url.pathname === "/survival/results/clear") {
        world.clears++;
        world.results = [];
        return ok({ ok: true });
      }
    }
    return ok({ message: `no fake for ${method} ${url}` }, 404);
  }) as typeof fetch;
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  // Leave no fresh start behind for the other test files, which share these modules.
  delete process.env.FACTORY_RESET_ID;
  (await import("../src/since")).setHistory(null, false);
  store.resetMemoryStore();
});

const { freshStart, resetStep, resetStatus } = await import("../src/reset");
const { resetPending, historySince } = await import("../src/since");
const store = await import("../src/store");

test("a new FACTORY_RESET_ID forgets everything, and the sentinel reads only what comes after", async () => {
  await store.db.setVote("finding:1", "user-1", "yes");
  await store.db.setJSON("train:queue", [7]);
  await store.db.setJSON("sentinel:state", { format: "old", lastPulledAt: "2026-12-01T00:00:00Z" });
  process.env.FACTORY_RESET_ID = "launch-1";
  const before = new Date().toISOString();
  const r = await freshStart(3_600_000);
  expect(r?.id).toBe("launch-1");
  expect(await store.db.votes("finding:1")).toEqual({});
  expect(await store.db.getJSON("train:queue")).toBeNull();
  const state = await store.db.getJSON<{ lastPulledAt: string }>("sentinel:state");
  expect(state!.lastPulledAt >= before).toBe(true);
  expect(resetPending()).toBe(true);
  expect(historySince()! >= before).toBe(true);
});

test("while the bot is paused before it ever ran, nothing happens", async () => {
  world.botStatus = "Stopped";
  await resetStep();
  expect(resetStatus()?.clearedAt).toBeUndefined();
  expect(resetPending()).toBe(true);
});

test("when the bot runs, the results are emptied, and again after a redeploy records one", async () => {
  world.botStatus = "Running";
  world.results = [{ episode: 88, outcome: "died" }, { episode: 89, outcome: "aborted" }];
  await resetStep();
  expect(world.clears).toBe(1);
  expect(world.results).toEqual([]);
  expect(resetStatus()?.clearedAt).toBeTruthy();

  await resetStep(); // nothing left: no call
  expect(world.clears).toBe(1);

  world.results = [{ episode: 90, outcome: "aborted" }]; // a redeploy cut an episode short
  await resetStep();
  expect(world.clears).toBe(2);

  world.timerUp = false; // mid-redeploy: it waits
  await resetStep();
  world.timerUp = true;
  expect(resetPending()).toBe(true);
});

test("only a pause completes it: a deployment going down another way doesn't", async () => {
  world.botStatus = "Undeploying";
  await resetStep();
  expect(resetPending()).toBe(true);
});

test("once the bot is seen paused, the fresh start is complete, and what the run left is forgotten", async () => {
  await store.db.hset("predict:90", "user-1", "short");
  world.botStatus = "Stopped";
  await resetStep();
  expect(resetPending()).toBe(false);
  expect(resetStatus()?.doneAt).toBeTruthy();
  expect(await store.db.hgetall("predict:90")).toEqual({});
  expect((await store.db.getJSON<{ id: string }>("factory:reset"))?.id).toBe("launch-1");
  expect((await store.db.getJSON<{ lastPulledAt: string }>("sentinel:state"))!.lastPulledAt).toBe(resetStatus()!.doneAt!);

  world.botStatus = "Running"; // launched: results are the bot's again
  world.results = [{ episode: 1, outcome: "died" }];
  await resetStep();
  expect(world.clears).toBe(2);
});

test("the same FACTORY_RESET_ID at the next boot forgets nothing", async () => {
  await store.db.setVote("finding:2", "user-1", "yes");
  await freshStart(3_600_000);
  expect(await store.db.votes("finding:2")).toEqual({ "user-1": "yes" });
  expect(resetPending()).toBe(false);
});
