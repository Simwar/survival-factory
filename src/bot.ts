// The bot's deployment: its public URLs, its survival timer, and the signals in its traces and usage.
import { deployment, traceCount, traces, usage, type TraceItem } from "./astro";
import { forget, memo } from "./memo";
import { db } from "./store";

export const BOT_ID = process.env.BOT_DEPLOYMENT_ID || "";

export interface BotInfo {
  id: string;
  name?: string;
  /** As the API words it, lowercased: running, pending, stopped, suspended, undeploying, error. */
  status?: string;
  /** False when the bot is stopped, paused or being removed: no view, and the timer does not answer. */
  running?: boolean;
  viewUrl?: string;
  timerUrl?: string;
}

const strip = (u?: string) => (u ? u.replace(/\/+$/, "") : undefined);

export function botInfo() {
  return memo<BotInfo>("bot", 20_000, async () => {
    // BOT_VIEW_URL and BOT_TIMER_URL override the deployment's own, e.g. for local development.
    const override = { viewUrl: strip(process.env.BOT_VIEW_URL), timerUrl: strip(process.env.BOT_TIMER_URL) };
    if (!BOT_ID) return { id: "", ...override };
    const d = await deployment(BOT_ID);
    const url = (name: string) => strip(d.external_urls?.find((u) => u.name === name)?.url);
    const status = (typeof d.status === "string" ? d.status : d.status?.value)?.toLowerCase();
    return {
      id: d.id ?? BOT_ID,
      name: d.display_name || d.name,
      status,
      // A redeploy shows as pending while the old pod still serves: only these have nothing to show.
      running: !["stopped", "suspended", "undeploying"].includes(status ?? ""),
      viewUrl: override.viewUrl ?? url("view"),
      timerUrl: override.timerUrl ?? url("timer"),
    };
  });
}

async function timerGet<T>(path: string): Promise<T> {
  const { value: bot, error } = await botInfo();
  if (!bot?.timerUrl) throw new Error(error || "the bot has no timer URL");
  if (bot.running === false) throw new Error(`the bot is ${bot.status}`);
  const res = await fetch(`${bot.timerUrl}${path}`, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`timer ${path} answered ${res.status}`);
  return (await res.json()) as T;
}

export interface TimerState {
  state: "resetting" | "ready" | "running" | "ended" | string;
  episodeId: number;
  bot: string | null;
  elapsedTicks: number;
  maxTicks: number;
  playing: boolean;
}

/** The running episode. Polled every 2s at most, whoever asks. */
export const timerState = () => memo<TimerState>("timer:state", 2_000, () => timerGet("/survival/state"));

export interface GameState {
  bot: string;
  build: string;
  playing: boolean;
  connected: boolean;
  stateAt: string | null;
  state: {
    gameplay?: { health?: number; hunger?: number; position?: { x: number; y: number; z: number }; dimension?: string; biome?: string; weather?: string; timeLabel?: string };
    action?: { current?: string; kind?: string; isIdle?: boolean };
    inventory?: { counts?: Record<string, number>; equipment?: Record<string, string | null> };
    nearby?: string[];
  } | null;
  feed: { at: string; kind: "tool" | "said"; tool?: string; text: string }[];
}

/** The bot's live state from Mindcraft (astro-mindcraft-ce astro/game-feed.js), on the timer port. */
export const gameState = () => memo<GameState>("bot:state", 2_000, () => timerGet("/bot/state"));

export interface BuildStats {
  build: string;
  difficulty: string;
  seed: string;
  model: string | null;
  episodes: number;
  medianTicks: number | null;
  bestTicks: number | null;
  survivedToCap: number;
  diedAtNight: number;
  aiStops: number;
  stalls: number;
  topCauses: { cause: string; count: number }[];
  firstEpisode: number;
  lastEpisode: number;
}

export interface EpisodeResult {
  episode: number;
  bot: string;
  build: string;
  model: string | null;
  difficulty?: string;
  seed?: string;
  outcome: "died" | "survived" | "stalled" | "aborted";
  survivedTicks: number;
  survivedDays: number;
  cause: string | null;
  atNight: boolean | null;
  aiStoppedTicks: number | null;
  aiStoppedReason: string | null;
  startedAt: string;
  endedAt: string;
}

/** One world's record: how often the bot lasted the full episode, out of the episodes it finished. */
export interface WorldTally {
  seed: string;
  /** Episodes that ended in a death or at the cap (stalled and aborted ones don't count). */
  attempts: number;
  /** Episodes it survived to the cap. */
  survived: number;
  bestTicks: number;
  lastSurvived?: { episode: number; build: string; endedAt: string };
}

export function tallyWorlds(results: EpisodeResult[]): Record<string, WorldTally> {
  const worlds: Record<string, WorldTally> = {};
  for (const r of results) {
    if (r.outcome !== "died" && r.outcome !== "survived") continue;
    const seed = r.seed ?? "unknown";
    const w = (worlds[seed] ??= { seed, attempts: 0, survived: 0, bestTicks: 0 });
    w.attempts++;
    w.bestTicks = Math.max(w.bestTicks, r.survivedTicks);
    if (r.outcome === "survived") {
      w.survived++;
      w.lastSurvived = { episode: r.episode, build: r.build, endedAt: r.endedAt };
    }
  }
  return worlds;
}

export interface Results {
  builds: BuildStats[];
  recent: EpisodeResult[];
  /** Every finished episode, tallied per world (seed). */
  worlds?: Record<string, WorldTally>;
  /** The world of the latest episode. */
  currentSeed?: string;
  /** Set when the timer did not answer and these are the last results saved. */
  savedAt?: string;
}

const SAVED_RESULTS = "saved:timer:results";

// The results live in the bot's Minecraft container, which stops with the bot. The factory keeps the last
// copy, so the builds still show while the bot is paused.
export const timerResults = () =>
  memo<Results>("timer:results", 15_000, async () => {
    try {
      const r = await timerGet<{ builds: BuildStats[]; results: EpisodeResult[] }>("/survival/results");
      const results = { builds: r.builds, recent: r.results.slice(-20).reverse(), worlds: tallyWorlds(r.results), currentSeed: r.results.at(-1)?.seed };
      await db.setJSON(SAVED_RESULTS, { ...results, savedAt: new Date().toISOString() }).catch(() => {});
      return results;
    } catch (err) {
      const saved = await db.getJSON<Results>(SAVED_RESULTS).catch(() => null);
      if (saved) return saved;
      throw err;
    }
  });

async function timerAdmin(path: string, body?: unknown): Promise<void> {
  // The controller's admin password: the same account secret the bot's deployment gives the controller.
  const password = process.env.TIMER_ADMIN_PASSWORD;
  if (!password) throw new Error("TIMER_ADMIN_PASSWORD is not set");
  const { value: bot } = await botInfo();
  if (!bot?.timerUrl) throw new Error("the bot has no timer URL");
  if (bot.running === false) throw new Error(`the bot is ${bot.status}`);
  const login = await fetch(`${bot.timerUrl}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!login.ok) throw new Error(`the timer refused the admin password (${login.status})`);
  const { token } = (await login.json()) as { token: string };
  const res = await fetch(`${bot.timerUrl}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`timer ${path} answered ${res.status}`);
}

/** End the running episode and start a new world. */
export const newEpisode = () => timerAdmin("/survival/reset", { reason: "new episode started by an admin in the Survival Factory" });

/** Forget every episode result, on the timer and in the factory's saved copy. */
export async function clearResults(): Promise<void> {
  await timerAdmin("/survival/results/clear");
  await db.del(SAVED_RESULTS);
  forget("timer:results");
}

type TurnKind = "self-prompt" | "chat" | "system event" | "death" | "goal stopped" | "other";

// The bot names each trace "<bot> <kind>" (src/telemetry/tracing.js in astro-mindcraft-ce).
function kindOf(name: string): TurnKind {
  for (const k of ["goal stopped", "system event", "self-prompt", "death", "chat"] as const) {
    if (name.endsWith(` ${k}`)) return k;
  }
  return "other";
}

function percentile(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? null;
}

export interface Signals {
  turns24h: number;
  lastHour: {
    turns: number;
    byKind: Record<TurnKind, number>;
    modelCostUsd: number;
    costPerTurnUsd: number | null;
    p50LatencyMs: number | null;
    p90LatencyMs: number | null;
  };
  recent: { id: string; kind: TurnKind; at: string; latencyMs: number; costUsd: number }[];
}

export const signals = () =>
  memo<Signals>("signals", 60_000, async () => {
    if (!BOT_ID) throw new Error("BOT_DEPLOYMENT_ID is not set");
    const now = Date.now();
    const [turns24h, hour] = await Promise.all([
      traceCount(BOT_ID, new Date(now - 24 * 3600_000)),
      traces(BOT_ID, new Date(now - 3600_000), 600),
    ]);
    const byKind = { "self-prompt": 0, chat: 0, "system event": 0, death: 0, "goal stopped": 0, other: 0 };
    for (const t of hour) byKind[kindOf(t.name)]++;
    const cost = hour.reduce((s, t) => s + (t.total_cost || 0), 0);
    const latencies = hour.map((t: TraceItem) => t.latency_ms).filter((x) => x > 0);
    return {
      turns24h,
      lastHour: {
        turns: hour.length,
        byKind,
        modelCostUsd: cost,
        costPerTurnUsd: hour.length ? cost / hour.length : null,
        p50LatencyMs: percentile(latencies, 0.5),
        p90LatencyMs: percentile(latencies, 0.9),
      },
      recent: hour.slice(0, 12).map((t) => ({
        id: t.trace_id,
        kind: kindOf(t.name),
        at: t.timestamp,
        latencyMs: t.latency_ms,
        costUsd: t.total_cost || 0,
      })),
    };
  });

export interface Cost {
  days: number;
  modelUsd: number;
  computeUsd: number | null;
  todayModelUsd: number | null;
  dailyModelUsd: number[];
  dailyTurns: number[];
  models: { model: string; costUsd: number }[];
}

export const cost = () =>
  memo<Cost>("cost", 5 * 60_000, async () => {
    if (!BOT_ID) throw new Error("BOT_DEPLOYMENT_ID is not set");
    const u = await usage(BOT_ID);
    const daily = u.cost_series ?? [];
    return {
      days: daily.length || 30,
      modelUsd: u.cost_usd,
      computeUsd: u.compute_cost_usd ?? null,
      todayModelUsd: daily.at(-1) ?? null,
      dailyModelUsd: daily,
      dailyTurns: u.request_series ?? [],
      models: (u.models ?? []).map((m) => ({ model: m.model, costUsd: m.cost_usd })),
    };
  });
