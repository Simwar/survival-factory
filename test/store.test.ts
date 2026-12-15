import { expect, test } from "bun:test";

// Run against a real Redis when TEST_REDIS_URL is set, e.g. docker run -p 16379:6379 redis:7-alpine
if (process.env.TEST_REDIS_URL) process.env.REDIS_URL = process.env.TEST_REDIS_URL;
const store = await import("../src/store");

test("a vote needs half the active people, rounded down, and at least one", () => {
  expect([0, 1, 2, 3, 4, 5, 6, 7, 10].map(store.threshold)).toEqual([1, 1, 1, 1, 2, 2, 3, 3, 5]);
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
