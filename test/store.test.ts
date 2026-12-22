import { expect, test } from "bun:test";

// Run against a real Redis when TEST_REDIS_URL is set, e.g. docker run -p 16379:6379 redis:7-alpine
if (process.env.TEST_REDIS_URL) process.env.REDIS_URL = process.env.TEST_REDIS_URL;
const store = await import("../src/store");

test("a vote needs half the active people, rounded down, and at least two", () => {
  expect([0, 1, 2, 3, 4, 5, 6, 7, 10].map(store.threshold)).toEqual([2, 2, 2, 2, 2, 2, 3, 3, 5]);
});

test(`people seen recently are active (${store.storeKind})`, async () => {
  const id = `test-${crypto.randomUUID()}`;
  await store.touch({ id, name: "Tess", email: "tess@example.com", admin: false });
  const active = await store.activePeople();
  const me = active.find((p) => p.id === id);
  expect(me?.name).toBe("Tess");
  expect(me?.email).toBe("tess@example.com");
  expect(Date.now() - new Date(me!.lastSeen).getTime()).toBeLessThan(10_000);
});

test(`people stop counting ${store.ACTIVE_MINUTES} minutes after their page last called (${store.storeKind})`, async () => {
  const here = `test-${crypto.randomUUID()}`;
  const left = `test-${crypto.randomUUID()}`;
  await store.db.touch({ id: here, admin: false }, Date.now() - (store.ACTIVE_MINUTES - 1) * 60_000);
  await store.db.touch({ id: left, admin: false }, Date.now() - (store.ACTIVE_MINUTES + 1) * 60_000);
  const ids = (await store.activePeople()).map((p) => p.id);
  expect(ids).toContain(here);
  expect(ids).not.toContain(left);
});

test(`votes, decisions and saved JSON round-trip (${store.storeKind})`, async () => {
  const key = `finding:${Math.floor(Math.random() * 1e9)}`;
  await store.db.setVote(key, "a", "yes");
  await store.db.setVote(key, "b", "no");
  await store.db.setVote(key, "c", "yes");
  await store.db.setVote(key, "c", null);
  expect(await store.db.votes(key)).toEqual({ a: "yes", b: "no" });

  const d = { outcome: "passed", by: "vote", yes: 1, no: 0, threshold: 1, active: 1, at: new Date().toISOString(), status: "acting" } as const;
  expect(await store.db.claim(key, d)).toBe(true);
  expect(await store.db.claim(key, { ...d, by: "admin" })).toBe(false);
  await store.db.putDecision(key, { ...d, status: "done" });
  expect(await store.db.decision(key)).toMatchObject({ by: "vote", status: "done" });

  await store.db.setJSON(`saved:${key}`, { n: 1 });
  expect(await store.db.getJSON(`saved:${key}`)).toEqual({ n: 1 });
  await store.db.del(`saved:${key}`);
  expect(await store.db.getJSON(`saved:${key}`)).toBeNull();
});
