import { expect, test } from "bun:test";
import { MAX_BEHIND, nextAnchor, ticksAt } from "../public/clock.js";

// The page's episode clock: readings arrive a few seconds old, and the clock must not go back for them.
const reading = (elapsedTicks: number, over: Partial<{ episodeId: number; state: string }> = {}) => ({ episodeId: 7, state: "running", elapsedTicks, maxTicks: 48000, ...over });

test("an old reading doesn't put the clock back; a newer one moves it forward", () => {
  const a = nextAnchor(null, reading(1000), 0);
  expect(ticksAt(a, 2000, 48000)).toBe(1040); // 2 s later, at 20 ticks a second
  // The next reading is 2 s old again: still 1000. The clock carries on from its anchor.
  const b = nextAnchor(a, reading(1000), 2000);
  expect(b).toBe(a);
  expect(ticksAt(b, 4000, 48000)).toBe(1080);
  // The timer measured again and is ahead of the clock: the clock jumps to it.
  const c = nextAnchor(b, reading(1100), 4000);
  expect(ticksAt(c, 4000, 48000)).toBe(1100);
});

test("a reading far behind, another episode or another state resets the clock", () => {
  const a = nextAnchor(null, reading(1000), 0);
  // 20 s on the clock shows 1400; the game says 1000: it ran slow or the bot was offline.
  expect(MAX_BEHIND).toBeLessThan(400);
  expect(ticksAt(nextAnchor(a, reading(1000), 20_000), 20_000, 48000)).toBe(1000);
  expect(ticksAt(nextAnchor(a, reading(10, { episodeId: 8 }), 1000), 1000, 48000)).toBe(10);
  const ended = nextAnchor(a, reading(1020, { state: "ended" }), 1000);
  expect(ticksAt(ended, 60_000, 48000)).toBe(1020); // an ended episode's clock stands still
  expect(ticksAt(nextAnchor(ended, reading(0, { episodeId: 8 }), 61_000), 61_000, 48000)).toBe(0);
});

test("the clock stops at the episode's length", () => {
  const a = nextAnchor(null, reading(47_990), 0);
  expect(ticksAt(a, 10_000, 48000)).toBe(48000);
});
