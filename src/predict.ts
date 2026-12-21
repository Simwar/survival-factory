// Predictions: "How long will Santa last?" Each person picks one of five ranges for an episode, before it
// starts or in its first two minutes of play. Once the episode being played locks, the next one opens, so there
// is always one to predict. When an episode ends, the right range earns 10 points and a neighbouring one 3.
// Stalled and aborted episodes don't count. Fixed choices only: nothing anyone types is shown.
import { timerResults, timerState, type EpisodeResult } from "./bot";
import { elfName } from "./elves";
import type { Viewer } from "./identity";
import { db } from "./store";

const TICKS_PER_MIN = 20 * 60;
export const LOCK_TICKS = 2 * TICKS_PER_MIN; // two minutes into the episode
const EXACT = 10;
const NEAR = 3;
const SCORES = "pred:scores";

export const BUCKETS = [
  { key: "lt5", label: "Under 5 min", upTo: 5 * TICKS_PER_MIN },
  { key: "5to10", label: "5 to 10 min", upTo: 10 * TICKS_PER_MIN },
  { key: "10to20", label: "10 to 20 min", upTo: 20 * TICKS_PER_MIN },
  { key: "20plus", label: "20 min or more", upTo: Infinity },
  { key: "all", label: "All 2 days", upTo: Infinity },
] as const;
export type Bucket = (typeof BUCKETS)[number]["key"];
const isBucket = (b: unknown): b is Bucket => BUCKETS.some((x) => x.key === b);

/** The range an episode's result falls in, or null when it doesn't count. */
export function bucketOf(r: Pick<EpisodeResult, "outcome" | "survivedTicks">): Bucket | null {
  if (r.outcome === "survived") return "all";
  if (r.outcome !== "died") return null;
  return BUCKETS.find((b) => b.key !== "all" && r.survivedTicks < b.upTo)!.key;
}

export function pointsFor(guess: Bucket, actual: Bucket): number {
  const i = BUCKETS.findIndex((b) => b.key === guess);
  const j = BUCKETS.findIndex((b) => b.key === actual);
  return i === j ? EXACT : Math.abs(i - j) === 1 ? NEAR : 0;
}

/** The episode people can predict now, and the one being played if its predictions are already locked. */
async function openEpisode(): Promise<{ episode: number; open: boolean; locksInTicks?: number; underWay?: number }> {
  const t = (await timerState()).value;
  if (!t) return { episode: 0, open: false };
  // Just after an episode ends the timer still reports it (its result is known): predict the next one. While the
  // world resets it already reports the next one.
  if (t.state === "ended") return { episode: t.episodeId + 1, open: true, locksInTicks: LOCK_TICKS };
  if (t.state !== "running") return { episode: t.episodeId, open: true, locksInTicks: LOCK_TICKS };
  if (t.elapsedTicks < LOCK_TICKS) return { episode: t.episodeId, open: true, locksInTicks: LOCK_TICKS - t.elapsedTicks };
  // Two minutes in, the episode being played locks and the next one opens. The controller numbers episodes one
  // after another, so the next one is this one plus 1.
  return { episode: t.episodeId + 1, open: true, locksInTicks: LOCK_TICKS, underWay: t.episodeId };
}

export class PredictError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export async function predict(who: Viewer, episode: number, bucket: unknown): Promise<void> {
  if (!isBucket(bucket)) throw new PredictError("Pick one of the ranges");
  const open = await openEpisode();
  if (!open.open || open.episode !== episode) throw new PredictError(`Predictions for episode ${episode} are closed`, 409);
  await db.hset(`pred:${episode}`, who.id, bucket);
}

/** Score every finished episode that has predictions and hasn't been scored. Runs every 30 seconds. */
export async function settle(): Promise<void> {
  const results = (await timerResults()).value?.recent ?? [];
  for (const r of results) {
    if (await db.getJSON(`pred:result:${r.episode}`)) continue;
    const guesses = await db.hgetall(`pred:${r.episode}`);
    const players = Object.keys(guesses).length;
    if (!players) continue;
    const actual = bucketOf(r);
    let winners = 0;
    if (actual) {
      for (const [id, guess] of Object.entries(guesses)) {
        const pts = isBucket(guess) ? pointsFor(guess, actual) : 0;
        if (pts === EXACT) winners++;
        if (pts) await db.zincrby(SCORES, pts, id);
      }
    }
    await db.setJSON(`pred:result:${r.episode}`, { episode: r.episode, bucket: actual, survivedTicks: r.survivedTicks, winners, players });
    console.log(`[predict] episode ${r.episode}: ${actual ?? "void"}, ${winners}/${players} right`);
  }
}

/** Points for something else elves do (a flag that led to a finding). */
export const award = (id: string, points: number) => db.zincrby(SCORES, points, id);

export async function predictionStatus(who: Viewer | null) {
  const open = await openEpisode();
  const guesses = open.episode ? await db.hgetall(`pred:${open.episode}`) : {};
  const counts = Object.fromEntries(BUCKETS.map((b) => [b.key, 0])) as Record<Bucket, number>;
  for (const g of Object.values(guesses)) if (isBucket(g)) counts[g]++;
  const recent = (await timerResults()).value?.recent ?? [];
  let last = null;
  for (const r of recent) {
    last = await db.getJSON<{ episode: number; bucket: Bucket | null; survivedTicks: number; winners: number; players: number }>(`pred:result:${r.episode}`);
    if (last) break;
  }
  const top = await db.ztop(SCORES, 5);
  const mine = who ? await db.zstanding(SCORES, who.id) : null;
  // Your pick for the episode being played, so it doesn't seem lost once the next one opens.
  const underWay =
    open.underWay != null
      ? { episode: open.underWay, mine: who ? (((await db.hgetall(`pred:${open.underWay}`))[who.id] as Bucket | undefined) ?? null) : null }
      : null;
  return {
    episode: open.episode,
    open: open.open,
    underWay,
    locksInSec: open.locksInTicks != null ? Math.round(open.locksInTicks / 20) : null,
    buckets: BUCKETS.map((b) => ({ key: b.key, label: b.label, count: counts[b.key] })),
    mine: who ? ((guesses[who.id] as Bucket | undefined) ?? null) : null,
    last,
    top: top.map(([id, points]) => ({ elf: elfName(id), points, me: id === who?.id })),
    me: who ? { elf: elfName(who.id), points: mine?.score ?? 0, rank: mine ? mine.rank + 1 : null } : null,
  };
}
