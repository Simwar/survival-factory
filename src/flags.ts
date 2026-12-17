// "Something's wrong": while watching, people flag a moment with one of five fixed reasons. Flags a minute apart
// in one episode make one moment; when enough people flag it (or one admin), the sentinel reads the bot's traces
// around it and files a finding, or matches it to an open one. Nothing anyone types is stored or shown: only the
// reason, who flagged (an ID), and the bot's own state at the time.
import { gameState, timerState } from "./bot";
import { record } from "./audit";
import type { Viewer } from "./identity";
import { award } from "./predict";
import { investigate } from "./sentinel/run";
import { db } from "./store";

export const REASONS = {
  stuck: "Stuck",
  circles: "Going in circles",
  danger: "In danger and not reacting",
  waste: "Wasting resources",
  odd: "Did something odd",
} as const;
export type Reason = keyof typeof REASONS;

const GROUP_MS = 60_000;
const THRESHOLD = Number(process.env.FLAG_THRESHOLD || 2);
// The bot's traces arrive when its thinking session ends, which can take minutes.
const WAIT_MS = Number(process.env.FLAG_WAIT_MIN || 10) * 60_000;
const PER_DAY = Number(process.env.FLAG_INVESTIGATIONS_PER_DAY || 10);
const PER_EPISODE = 5;
const FLAG_POINTS = 5;
const MOMENTS = "flags:moments";

export type MomentStatus = "collecting" | "queued" | "investigating" | "filed" | "matched" | "nothing" | "full" | "skipped" | "failed";

export interface Moment {
  id: string;
  episode: number;
  /** Game ticks into the episode at the first flag. */
  atTicks: number;
  startAt: number;
  lastAt: number;
  flaggers: string[];
  reasons: Partial<Record<Reason, number>>;
  status: MomentStatus;
  runAfter?: number;
  issue?: number;
  url?: string;
  /** What the bot was doing, from the game: never from the people who flagged. */
  snapshot?: { action?: string; health?: number; hunger?: number; tools?: string[] };
}

export class FlagError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

async function load(): Promise<Moment[]> {
  return (await db.getJSON<Moment[]>(MOMENTS)) ?? [];
}

async function save(moments: Moment[]): Promise<void> {
  await db.setJSON(MOMENTS, moments.slice(-50));
}

const clock = (ticks: number) => {
  const s = Math.floor(ticks / 20);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

export const reasonsText = (m: Pick<Moment, "reasons">) =>
  Object.entries(m.reasons)
    .map(([k, n]) => `${REASONS[k as Reason]}${n! > 1 ? ` ×${n}` : ""}`)
    .join(", ");

export function summary(m: Moment, who?: Viewer | null) {
  return {
    id: m.id,
    episode: m.episode,
    at: clock(m.atTicks),
    reasons: reasonsText(m),
    flaggers: m.flaggers.length,
    needed: THRESHOLD,
    status: m.status,
    runAfter: m.runAfter ? new Date(m.runAfter).toISOString() : undefined,
    issue: m.issue,
    url: m.url,
    mine: who ? m.flaggers.includes(who.id) : false,
  };
}

export async function flag(who: Viewer, reason: unknown) {
  if (typeof reason !== "string" || !(reason in REASONS)) throw new FlagError("Pick one of the reasons");
  const t = (await timerState()).value;
  if (!t || t.state !== "running") throw new FlagError("Flag a moment while an episode is running", 409);
  if ((await db.bump(`flag:rate:${who.id}`, 60)) > 1) throw new FlagError("One flag a minute, please", 429);
  if ((await db.bump(`flag:episode:${t.episodeId}:${who.id}`, 6 * 3600)) > PER_EPISODE) throw new FlagError(`${PER_EPISODE} flags an episode at most`, 429);

  const now = Date.now();
  const moments = await load();
  let m = moments.find((x) => x.episode === t.episodeId && now - x.lastAt <= GROUP_MS && (x.status === "collecting" || x.status === "queued"));
  if (!m) {
    const g = (await gameState()).value?.state;
    m = {
      id: `${t.episodeId}-${t.elapsedTicks}`,
      episode: t.episodeId,
      atTicks: t.elapsedTicks,
      startAt: now,
      lastAt: now,
      flaggers: [],
      reasons: {},
      status: "collecting",
      snapshot: {
        action: g?.action?.current,
        health: g?.gameplay?.health,
        hunger: g?.gameplay?.hunger,
        tools: ((await gameState()).value?.feed ?? []).filter((f) => f.kind === "tool").slice(0, 3).map((f) => f.tool ?? ""), // tool names only
      },
    };
    moments.push(m);
  }
  if (!m.flaggers.includes(who.id)) m.flaggers.push(who.id);
  m.reasons[reason as Reason] = (m.reasons[reason as Reason] ?? 0) + 1;
  m.lastAt = now;
  if (m.status === "collecting" && (m.flaggers.length >= THRESHOLD || who.admin)) {
    m.status = "queued";
    m.runAfter = now + WAIT_MS;
  }
  await save(moments);
  record({ name: `Flagged: ${REASONS[reason as Reason]} in episode ${m.episode}`, who, session: `moment:${m.id}`, attributes: { "factory.reason": reason, "factory.episode": m.episode }, output: summary(m) });
  return summary(m, who);
}

let busy = false;

/** Investigate the next moment that is due. Runs every minute; one investigation at a time. Tests pass their own `investigator`. */
export async function flagTick(investigator: typeof investigate = investigate): Promise<void> {
  if (busy) return;
  const moments = await load();
  const m = moments.find((x) => x.status === "queued" && (x.runAfter ?? 0) <= Date.now());
  if (!m) return;
  busy = true;
  try {
    const day = new Date().toISOString().slice(0, 10);
    if ((await db.bump(`flag:investigations:${day}`, 26 * 3600)) > PER_DAY) {
      m.status = "skipped";
      await save(moments);
      return;
    }
    m.status = "investigating";
    await save(moments);
    const note = `**Flagged by ${m.flaggers.length} ${m.flaggers.length === 1 ? "elf" : "elves"}** in the Survival Factory, episode ${m.episode} at ${clock(m.atTicks)}: ${reasonsText(m)}.${m.snapshot?.action ? ` The bot was on: ${m.snapshot.action}.` : ""}`;
    const result = await investigator({ from: new Date(m.startAt - 15 * 60_000), note });
    Object.assign(m, { status: result.status, issue: result.issue, url: result.url });
    if (result.status === "filed" || result.status === "matched") for (const id of m.flaggers) await award(id, FLAG_POINTS);
  } catch (err) {
    m.status = "failed";
    console.error(`[flags] moment ${m.id}: ${err instanceof Error ? err.message : err}`);
  } finally {
    busy = false;
    const all = await load();
    const i = all.findIndex((x) => x.id === m.id);
    if (i >= 0) all[i] = m;
    await save(all);
    record({ name: `Moment ${m.id}: ${m.status}${m.issue ? ` #${m.issue}` : ""}`, session: `moment:${m.id}`, output: summary(m) });
  }
}

export async function recentMoments(who: Viewer | null) {
  return (await load()).slice(-8).reverse().map((m) => summary(m, who));
}

export function startFlags(): void {
  setInterval(() => void flagTick().catch((e) => console.error(`[flags] ${e instanceof Error ? e.message : e}`)), 60_000);
}
