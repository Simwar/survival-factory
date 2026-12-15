// The bot's deployment: its public URLs, its survival timer, and the signals in its traces and usage.
import { deployment, traceCount, traces, usage, type TraceItem } from "./astro";
import { memo } from "./memo";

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

export const timerResults = () =>
  memo<{ builds: BuildStats[]; recent: EpisodeResult[] }>("timer:results", 15_000, async () => {
    const r = await timerGet<{ builds: BuildStats[]; results: EpisodeResult[] }>("/survival/results");
    return { builds: r.builds, recent: r.results.slice(-20).reverse() };
  });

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
