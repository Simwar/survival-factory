import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

// Predictions, flags and elves against a fake survival timer (and the bot's live state on it).
process.env.BOT_TIMER_URL = "http://timer.fake";
process.env.FLAG_THRESHOLD = "2";
process.env.FLAG_WAIT_MIN = "0";
delete process.env.BOT_DEPLOYMENT_ID;
delete process.env.REDIS_URL;

const world = {
  state: "running",
  episodeId: 5,
  elapsedTicks: 600,
  results: [] as { episode: number; outcome: string; survivedTicks: number; seed: string }[],
};
const realFetch = globalThis.fetch;
beforeAll(() => {
  process.env.BOT_TIMER_URL = "http://timer.fake"; // other test files set their own at load time
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    // Another test file may have set BOT_DEPLOYMENT_ID: answer the Astropods API too, never the real one.
    if (url.host === "login.astropods.com") return Response.json({ access_token: "tok", expires_in: 300 });
    if (url.host === "astropods.com") return Response.json({ deployment: { id: "dep", status: "Running", external_urls: [{ name: "timer", url: "http://timer.fake", type: "endpoint", ready: true }] } });
    if (url.host !== "timer.fake") return realFetch(input, init);
    if (url.pathname === "/survival/state") return Response.json({ state: world.state, episodeId: world.episodeId, bot: "survivor", elapsedTicks: world.elapsedTicks, maxTicks: 48000, playing: true });
    if (url.pathname === "/survival/results") return Response.json({ builds: [], results: world.results.map((r) => ({ bot: "survivor", build: "b", model: null, survivedDays: 0, cause: null, atNight: null, aiStoppedTicks: null, aiStoppedReason: null, startedAt: "", endedAt: "", ...r })) });
    if (url.pathname === "/bot/state")
      return Response.json({ bot: "survivor", build: "b", playing: true, connected: true, stateAt: new Date().toISOString(), state: { gameplay: { health: 12, hunger: 9 }, action: { current: "collectBlocks" } }, feed: [{ at: "", kind: "tool", tool: "collectBlocks", text: "{}" }, { at: "", kind: "said", text: "anything the bot said" }] });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const { elfName, watching, watchers } = await import("../src/elves");
const { bucketOf, pointsFor, predict, settle, predictionStatus } = await import("../src/predict");
const { flag, flagTick, recentMoments } = await import("../src/flags");
const store = await import("../src/store");
const { forget } = await import("../src/memo");

const person = (n: number, admin = false) => ({ id: `user_${n}`, name: `Person ${n}`, admin });
const fresh = () => ["bot", "timer:state", "timer:results", "bot:state"].forEach(forget);

beforeEach(() => {
  store.resetMemoryStore();
  Object.assign(world, { state: "running", episodeId: 5, elapsedTicks: 600, results: [] });
  fresh();
});

test("elf names come from word lists, the same for the same person", () => {
  expect(elfName("user_1")).toBe(elfName("user_1"));
  expect(elfName("user_1")).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+ \d{1,2}$/);
  expect(elfName("user_1")).not.toBe(elfName("user_2"));
});

test("elves watching counts the people seen in the last 30 seconds", () => {
  const before = watchers();
  watching("user_w1");
  watching("user_w2");
  watching("user_w1");
  expect(watchers()).toBe(before + 2);
});

test("an episode's result falls in one range, and points reward the right and neighbouring ones", () => {
  expect(bucketOf({ outcome: "died", survivedTicks: 3000 })).toBe("lt5");
  expect(bucketOf({ outcome: "died", survivedTicks: 9000 })).toBe("5to10");
  expect(bucketOf({ outcome: "died", survivedTicks: 47000 })).toBe("20plus");
  expect(bucketOf({ outcome: "survived", survivedTicks: 48000 })).toBe("all");
  expect(bucketOf({ outcome: "stalled", survivedTicks: 9000 })).toBeNull();
  expect([pointsFor("5to10", "5to10"), pointsFor("lt5", "5to10"), pointsFor("10to20", "5to10"), pointsFor("all", "5to10")]).toEqual([10, 3, 3, 0]);
});

test("predictions lock two minutes into an episode, and the next one opens right away", async () => {
  await predict(person(1), 5, "5to10"); // 600 ticks in: open
  expect((await predictionStatus(person(1))).underWay).toBeNull();
  world.elapsedTicks = 3000;
  fresh();
  await expect(predict(person(2), 5, "lt5")).rejects.toMatchObject({ status: 409 });
  // While episode 5 is played, episode 6 is open; your pick for 5 still shows.
  await predict(person(2), 6, "lt5");
  const s = await predictionStatus(person(1));
  expect(s).toMatchObject({ episode: 6, open: true, underWay: { episode: 5, mine: "5to10" } });
  expect((await predictionStatus(person(3))).underWay).toEqual({ episode: 5, mine: null });
  expect((await predictionStatus(null)).underWay).toEqual({ episode: 5, mine: null });
  world.state = "ended"; // the timer still reports episode 5, whose result is known
  fresh();
  await expect(predict(person(2), 5, "lt5")).rejects.toMatchObject({ status: 409 });
  await predict(person(3), 6, "all");
  expect((await predictionStatus(person(2))).buckets.filter((b) => b.count)).toMatchObject([
    { key: "lt5", count: 1 },
    { key: "all", count: 1 },
  ]);
  await expect(predict(person(3), 6, "nonsense")).rejects.toMatchObject({ status: 400 });
  // Episode 6 starts: picks made while 5 was played still count, and 6 stays open for its first two minutes.
  Object.assign(world, { state: "running", episodeId: 6, elapsedTicks: 200 });
  fresh();
  expect(await predictionStatus(person(2))).toMatchObject({ episode: 6, open: true, mine: "lt5", underWay: null });
});

test("a finished episode scores its predictions once, and the leaderboard shows elf names only", async () => {
  await predict(person(1), 5, "5to10");
  await predict(person(2), 5, "lt5");
  await predict(person(3), 5, "all");
  world.results = [{ episode: 5, outcome: "died", survivedTicks: 9000, seed: "s" }];
  fresh();
  await settle();
  await settle(); // twice: scored once
  const s = await predictionStatus(person(1));
  expect(s.last).toMatchObject({ episode: 5, bucket: "5to10", winners: 1, players: 3 });
  expect(s.top).toEqual([
    { elf: elfName("user_1"), points: 10, me: true },
    { elf: elfName("user_2"), points: 3, me: false },
  ]);
  expect(s.me).toEqual({ elf: elfName("user_1"), points: 10, rank: 1 });
  expect(JSON.stringify(s)).not.toContain("Person");
});

test("flags a minute apart make one moment; two people queue it; one flag a minute each", async () => {
  const first = await flag(person(1), "stuck");
  expect(first).toMatchObject({ episode: 5, flaggers: 1, needed: 2, status: "collecting", reasons: "Stuck" });
  await expect(flag(person(1), "stuck")).rejects.toMatchObject({ status: 429 });
  const second = await flag(person(2), "circles");
  expect(second).toMatchObject({ id: first.id, flaggers: 2, status: "queued", reasons: "Stuck, Going in circles" });
  await expect(flag(person(3), "made up")).rejects.toMatchObject({ status: 400 });
});

test("one admin's flag queues a moment; no flags between episodes", async () => {
  expect((await flag(person(9, true), "danger")).status).toBe("queued");
  world.state = "resetting";
  fresh();
  await expect(flag(person(4), "odd")).rejects.toMatchObject({ status: 409 });
});

test("an investigated moment that files a finding gives each flagger points, and keeps only game facts", async () => {
  await flag(person(1), "stuck");
  await flag(person(2), "stuck");
  let note = "";
  await flagTick(async ({ note: n }) => {
    note = n;
    return { status: "filed", issue: 42, url: "https://github.com/owner/bot/issues/42" };
  });
  const [m] = await recentMoments(person(1));
  expect(m).toMatchObject({ status: "filed", issue: 42, mine: true, flaggers: 2 });
  expect(note).toContain("**Flagged by 2 elves** in the Survival Factory, episode 5 at 0:30: Stuck ×2. The bot was on: collectBlocks.");
  expect(note).not.toContain("anything the bot said");
  expect((await predictionStatus(person(2))).me?.points).toBe(5);
});

test("a moment that finds nothing earns no points", async () => {
  await flag(person(1), "odd");
  await flag(person(2), "odd");
  await flagTick(async () => ({ status: "nothing" }));
  expect((await recentMoments(null))[0]?.status).toBe("nothing");
  expect((await predictionStatus(person(1))).me?.points).toBe(0);
});
