// The factory: one page that shows the survival bot, its timer, its signals and its cost.
import { join } from "node:path";
import { botInfo, cost, signals, timerResults, timerState } from "./bot";
import { viewer } from "./identity";
import { ACTIVE_DAYS, activePeople, storeKind, threshold, touch } from "./store";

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
    people: { active: people.length, activeDays: ACTIVE_DAYS, threshold: threshold(people.length) },
    errors: Object.fromEntries(
      Object.entries({ bot: bot.error, results: results.error, signals: sig.error, cost: spend.error }).filter(([, e]) => e),
    ),
  };
}

async function staticFile(path: string): Promise<Response> {
  const name = path === "/" ? "index.html" : path.slice(1);
  if (name.includes("..") || name.startsWith("/")) return new Response("Not found", { status: 404 });
  const file = Bun.file(join(PUBLIC, name));
  if (!(await file.exists())) return new Response("Not found", { status: 404 });
  return new Response(file, { headers: { "Cache-Control": name.endsWith(".html") ? "no-cache" : "public, max-age=300" } });
}

Bun.serve({
  port: PORT,
  idleTimeout: 30,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") return new Response("ok");

    const who = await viewer(req);
    if (who) void touch(who);

    if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
    switch (url.pathname) {
      case "/api/me":
        return json({ viewer: who, store: storeKind });
      case "/api/live": {
        const t = await timerState();
        return json({ timer: t.value ?? null, at: t.at, error: t.error });
      }
      case "/api/overview":
        return json(await overview());
      default:
        return url.pathname.startsWith("/api/") ? json({ error: "not found" }, 404) : staticFile(url.pathname);
    }
  },
  error(err) {
    console.error(err);
    return json({ error: "internal error" }, 500);
  },
});

console.log(`[factory] listening on ${PORT} (store: ${storeKind}, bot: ${process.env.BOT_DEPLOYMENT_ID || "unset"})`);

// Fill the caches at boot, and say in the logs whether the machine app can read the bot.
async function warm() {
  const [bot, sig, spend] = await Promise.all([botInfo(), signals(), cost()]);
  const b = bot.value;
  const status = `${b?.status ?? "?"}${b?.statusReason ? ` (${b.statusReason})` : ""}`;
  console.log(bot.error ? `[factory] bot deployment: ${bot.error}` : `[factory] bot ${b?.name ?? b?.id}: ${status}, view ${b?.viewUrl ? "yes" : "no"}, timer ${b?.timerUrl ? "yes" : "no"}`);
  console.log(sig.error ? `[factory] traces: ${sig.error}` : `[factory] traces: ${sig.value?.turns24h} in the last 24h, ${sig.value?.lastHour.turns} in the last hour`);
  console.log(spend.error ? `[factory] usage: ${spend.error}` : `[factory] usage: $${spend.value?.modelUsd.toFixed(2)} model spend over ${spend.value?.days} days`);
}
void warm();
