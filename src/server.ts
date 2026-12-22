// The factory: one page that shows the survival bot, its timer, its signals and its cost, and the production
// line where people vote on findings and pull requests.
import { join } from "node:path";
import { botInfo, clearResults, cost, gameState, newEpisode, signals, timerResults, timerState } from "./bot";
import { board, canLabel, ensureLabels, REPO, tokenExpiry } from "./github";
import { viewer, type Viewer } from "./identity";
import { line, LineError, overrule, sweep, vote, type Kind } from "./line";
import { runSentinel, scheduleSentinel, sentinelRunning, sentinelStatus } from "./sentinel/run";
import { depart, startTrain } from "./train";
import { record } from "./audit";
import { watchers, watching } from "./elves";
import { flag, FlagError, REASONS, recentMoments, startFlags } from "./flags";
import { predict, PredictError, predictionStatus, settle } from "./predict";
import { ACTIVE_MINUTES, activePeople, storeKind, threshold, touch } from "./store";
import { freshStart } from "./reset";

const PORT = Number(process.env.PORT || 80);
const PUBLIC = join(import.meta.dir, "..", "public");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

async function overview() {
  const [bot, results, sig, spend, people] = await Promise.all([
    botInfo(),
    timerResults(),
    signals(),
    cost(),
    activePeople().catch(() => []),
  ]);
  return {
    bot: bot.value ?? null,
    results: results.value ?? null,
    signals: sig.value ? { ...sig.value, at: sig.at } : null,
    cost: spend.value ?? null,
    people: { active: people.length, activeMinutes: ACTIVE_MINUTES, threshold: threshold(people.length) },
    errors: Object.fromEntries(
      Object.entries({ bot: bot.error, results: results.error, signals: sig.error, cost: spend.error }).filter(([, e]) => e),
    ),
  };
}

// Only the factory's own scripts run on its page, so text that slips past escaping can't run as script, and
// only the factory or the platform's own pages may frame it (votes are clicks).
const CSP = "script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self' https://astropods.com https://*.astropods.com https://*.astropods.ai";

async function staticFile(path: string): Promise<Response> {
  const name = path === "/" ? "index.html" : path.slice(1);
  if (name.includes("..") || name.startsWith("/")) return new Response("Not found", { status: 404 });
  const file = Bun.file(join(PUBLIC, name));
  if (!(await file.exists())) return new Response("Not found", { status: 404 });
  // Revalidate everything: the page and its script change together on each deploy.
  return new Response(file, { headers: { "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff", ...(name.endsWith(".html") ? { "Content-Security-Policy": CSP } : {}) } });
}

// Writes come only from the factory's own page: a JSON body, a custom header (which another site cannot
// send without a CORS preflight this server never answers) and, when the browser sends one, our own origin.
function sameSite(req: Request): boolean {
  if (req.headers.get("x-factory") !== "1") return false;
  if (!req.headers.get("content-type")?.startsWith("application/json")) return false;
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === (req.headers.get("x-forwarded-host") ?? new URL(req.url).host);
  } catch {
    return false;
  }
}

const KINDS = new Set<Kind>(["finding", "pr"]);

/** The title of a finding or pull request, from the cached board, for readable traces. */
async function titleOf(kind: Kind, number: number): Promise<string | undefined> {
  const b = (await board()).value;
  const all = [...(b?.findings ?? []), ...(b?.approved ?? []), ...(b?.pulls ?? []), ...(b?.drafts ?? []), ...(b?.merged ?? [])];
  return all.find((i) => i.kind === kind && i.number === number)?.title;
}

const VERB = { finding: "Build it", pr: "Ship it" } as const;

// The page's theme. SEASON=christmas or none forces it; auto (the default) is Christmas from December 1 to
// January 6. Only the page changes, never the bot's world.
function season(now = new Date()): "christmas" | "none" {
  const s = (process.env.SEASON || "auto").toLowerCase();
  if (s === "christmas" || s === "none") return s;
  const m = now.getUTCMonth();
  const d = now.getUTCDate();
  return m === 11 || (m === 0 && d <= 6) ? "christmas" : "none";
}

async function post(path: string, req: Request, who: Viewer | null): Promise<Response> {
  if (!sameSite(req)) return json({ error: "forbidden" }, 403);
  if (!who) return json({ error: "Sign in to vote" }, 401);
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const kind = body.kind as Kind;
  const number = Number(body.number);
  const target = KINDS.has(kind) && Number.isInteger(number) && number > 0;

  switch (path) {
    case "/api/vote": {
      if (!target) return json({ error: "kind and number are required" }, 400);
      const choice = body.vote === "yes" || body.vote === "no" ? body.vote : body.vote === null ? null : undefined;
      if (choice === undefined) return json({ error: "vote is yes, no or null" }, 400);
      const title = await titleOf(kind, number);
      const name = choice ? `${VERB[kind]}: ${choice} on #${number}` : `Took back a vote on #${number}`;
      const attributes = { "factory.kind": kind, "factory.number": number, "factory.vote": choice ?? "none" };
      try {
        const tally = await vote(who, kind, number, choice);
        record({ name, who, session: `${kind}:${number}`, attributes: { ...attributes, "factory.decision": tally.decision?.outcome }, input: { kind, number, title, vote: choice }, output: tally });
        return json({ tally });
      } catch (err) {
        record({ name, who, session: `${kind}:${number}`, attributes, input: { kind, number, title, vote: choice }, error: err });
        throw err;
      }
    }
    case "/api/overrule": {
      if (!target) return json({ error: "kind and number are required" }, 400);
      if (body.outcome !== "passed" && body.outcome !== "rejected") return json({ error: "outcome is passed or rejected" }, 400);
      const outcome = body.outcome;
      const title = await titleOf(kind, number);
      const name = `Admin ${outcome === "passed" ? "passed" : "rejected"} #${number}`;
      const attributes = { "factory.kind": kind, "factory.number": number, "factory.outcome": outcome };
      try {
        const decision = await overrule(who, kind, number, outcome);
        record({ name, who, session: `${kind}:${number}`, attributes, input: { kind, number, title, outcome }, output: decision });
        return json({ decision });
      } catch (err) {
        record({ name, who, session: `${kind}:${number}`, attributes, input: { kind, number, title, outcome }, error: err });
        throw err;
      }
    }
    case "/api/predict": {
      const episode = Number(body.episode);
      await predict(who, episode, body.bucket);
      record({ name: `Predicted episode ${episode}: ${String(body.bucket)}`, who, session: `predict:${episode}`, attributes: { "factory.episode": episode, "factory.bucket": String(body.bucket) } });
      return json(await predictionStatus(who));
    }
    case "/api/flag":
      return json({ moment: await flag(who, body.reason) });
    case "/api/admin/new-episode":
    case "/api/admin/clear-results": {
      if (!who.admin) return json({ error: "Only admins can do that" }, 403);
      if (path === "/api/admin/new-episode") await newEpisode();
      else await clearResults();
      console.log(`[factory] ${path.split("/").pop()} by an admin`);
      record({ name: path === "/api/admin/new-episode" ? "Admin: new episode" : "Admin: cleared the results", who, session: "admin" });
      return json({ ok: true });
    }
    case "/api/admin/ship-now": {
      if (!who.admin) return json({ error: "Only admins can do that" }, 403);
      const run = await depart("admin");
      console.log("[factory] ship-now by an admin");
      record({ name: "Admin: ship now", who, session: "release", output: run });
      return json({ ok: true, departure: run });
    }
    case "/api/admin/run-sentinel": {
      if (!who.admin) return json({ error: "Only admins can do that" }, 403);
      if (sentinelRunning()) return json({ ok: true, already: true });
      void runSentinel("admin"); // takes minutes: the page polls /api/sentinel
      console.log("[factory] run-sentinel by an admin");
      record({ name: "Admin: run the sentinel", who, session: "admin" });
      return json({ ok: true });
    }
    default:
      return json({ error: "not found" }, 404);
  }
}

Bun.serve({
  port: PORT,
  idleTimeout: 30,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") return new Response("ok");

    const who = await viewer(req);
    if (who) void touch(who);

    try {
      if (req.method === "POST") return await post(url.pathname, req, who);
      if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
      switch (url.pathname) {
        case "/api/me":
          return json({ viewer: who, store: storeKind, repo: REPO, season: season() });
        case "/api/live": {
          if (who) watching(who.id);
          const [t, g] = await Promise.all([timerState(), gameState()]);
          return json({ timer: t.value ?? null, game: g.value ?? null, watching: watchers(), at: t.at, error: t.error });
        }
        case "/api/predict":
          return json(await predictionStatus(who));
        case "/api/flags":
          return json({ reasons: REASONS, moments: await recentMoments(who) });
        case "/api/overview":
          return json(await overview());
        case "/api/line":
          return json(await line(who));
        case "/api/sentinel":
          return json(await sentinelStatus());
        default:
          return url.pathname.startsWith("/api/") ? json({ error: "not found" }, 404) : staticFile(url.pathname);
      }
    } catch (err) {
      if (err instanceof LineError || err instanceof PredictError || err instanceof FlagError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: err instanceof Error ? err.message : "internal error" }, 500);
    }
  },
  error(err) {
    console.error(err);
    return json({ error: "internal error" }, 500);
  },
});

console.log(`[factory] listening on ${PORT} (store: ${storeKind}, bot: ${process.env.BOT_DEPLOYMENT_ID || "unset"}, repo: ${REPO})`);

// A fresh start first, when FACTORY_RESET_ID is new, so nothing below sees the old state.
try {
  await freshStart();
} catch (err) {
  console.error(`[reset] could not check for a fresh start: ${err instanceof Error ? err.message : err}`);
}

// Fill the caches at boot, and say in the logs whether the machine app and the GitHub token work.
async function warm() {
  const [bot, sig, spend] = await Promise.all([botInfo(), signals(), cost()]);
  const b = bot.value;
  console.log(bot.error ? `[factory] bot deployment: ${bot.error}` : `[factory] bot ${b?.name ?? b?.id}: ${b?.status ?? "?"}, view ${b?.viewUrl ? "yes" : "no"}, timer ${b?.timerUrl ? "yes" : "no"}`);
  console.log(sig.error ? `[factory] traces: ${sig.error}` : `[factory] traces: ${sig.value?.turns24h} in the last 24h, ${sig.value?.lastHour.turns} in the last hour`);
  console.log(spend.error ? `[factory] usage: ${spend.error}` : `[factory] usage: $${spend.value?.modelUsd.toFixed(2)} model spend over ${spend.value?.days} days`);
  if (process.env.GITHUB_TOKEN) {
    await ensureLabels();
    const gh = await board();
    const expires = tokenExpiry();
    if (expires) {
      const days = Math.floor((Date.parse(expires) - Date.now()) / 86_400_000);
      console.log(`[factory] github: the token expires ${expires} (in ${days} days)${days < 14 ? ": renew it, or the votes stop reaching GitHub" : ""}`);
    }
    console.log(gh.error ? `[factory] github: ${gh.error}` : `[factory] github ${REPO}: ${gh.value?.findings.length} findings to vote on, ${gh.value?.approved.length} approved, ${gh.value?.pulls.length} pull requests`);
    const probe = gh.value?.findings[0] ?? gh.value?.approved[0];
    if (probe) {
      const ok = await canLabel(probe.number);
      console.log(ok === true ? "[factory] github: the token can label issues" : `[factory] github: the token cannot label issues, so approving and filing findings will fail: ${ok}`);
    }
  }
}
void warm();

// The threshold moves as people come and go, so open items are re-checked every 5 minutes.
if (process.env.GITHUB_TOKEN) setInterval(() => void sweep(), 5 * 60_000);

scheduleSentinel();
if (process.env.GITHUB_TOKEN) startTrain();
setInterval(() => void settle().catch((e) => console.error(`[predict] ${e instanceof Error ? e.message : e}`)), 30_000);
if (process.env.GITHUB_TOKEN) startFlags();
