// The episode clock on the page. The timer measures the episode every few seconds and the server caches its
// answer for two more, so a reading can be several seconds old when it arrives. Counting on from each reading
// as if it were fresh put the clock back by that much on every poll. Instead the clock counts on from an
// anchor, and moves the anchor only when a reading is ahead of the clock, is for another episode or state, or
// is far behind it (the game ran slower than real time, or the bot was offline and its time didn't count).

export const TICKS_PER_SEC = 20;
/** A reading this far behind the clock is not just old: the clock is wrong. Readings are at most ~10 s old. */
export const MAX_BEHIND = 15 * TICKS_PER_SEC;

/**
 * The anchor to count from after a reading arrives at `now` (ms since the epoch).
 * @param {{ episode: number, state: string, ticks: number, at: number } | null | undefined} anchor
 * @param {{ episodeId: number, state: string, elapsedTicks: number, maxTicks: number }} timer
 * @param {number} now
 */
export function nextAnchor(anchor, timer, now) {
  if (anchor && timer.state === "running" && anchor.state === "running" && anchor.episode === timer.episodeId) {
    const shown = ticksAt(anchor, now, timer.maxTicks);
    if (timer.elapsedTicks <= shown && shown - timer.elapsedTicks < MAX_BEHIND) return anchor;
  }
  return { episode: timer.episodeId, state: timer.state, ticks: timer.elapsedTicks, at: now };
}

/**
 * The clock at `now`: a running episode advances 20 ticks a second.
 * @param {{ state: string, ticks: number, at: number }} anchor
 * @param {number} now
 * @param {number} maxTicks
 */
export function ticksAt(anchor, now, maxTicks) {
  if (anchor.state !== "running") return anchor.ticks;
  return Math.min(maxTicks, anchor.ticks + ((now - anchor.at) / 1000) * TICKS_PER_SEC);
}
