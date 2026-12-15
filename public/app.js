const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const TICKS_PER_SEC = 20;
const TICKS_PER_DAY = 24000;

const clockText = (ticks) => {
  const s = Math.floor(ticks / TICKS_PER_SEC);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};
const days = (ticks) => (ticks / TICKS_PER_DAY).toFixed(2);
const usd = (x) => (x == null ? "—" : x < 1 ? `$${x.toFixed(3)}` : `$${x.toFixed(2)}`);
const ms = (x) => (x == null ? "—" : x >= 1000 ? `${(x / 1000).toFixed(1)}s` : `${Math.round(x)}ms`);
const ago = (iso) => {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  return s < 60 ? `${Math.round(s)}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
};

async function getJSON(path) {
  const res = await fetch(path, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return res.json();
}

// ---- Who is here ----------------------------------------------------------------------------------------

getJSON("/api/me")
  .then(({ viewer }) => {
    $("who").innerHTML = viewer
      ? `Signed in as <b>${esc(viewer.name || viewer.email || viewer.id)}</b>${viewer.admin ? '<span class="admin">admin</span>' : ""}`
      : "Not signed in";
  })
  .catch(() => {});

// ---- The live timer -------------------------------------------------------------------------------------

let live = null; // { timer, fetchedAt }

async function pollLive() {
  try {
    const { timer } = await getJSON("/api/live");
    if (timer) live = { timer, fetchedAt: Date.now() };
  } catch {}
}

function drawClock() {
  if (!live) return;
  const t = live.timer;
  // Between polls, a running episode advances 20 ticks a second.
  const ticks = t.state === "running" ? Math.min(t.maxTicks, t.elapsedTicks + ((Date.now() - live.fetchedAt) / 1000) * TICKS_PER_SEC) : t.elapsedTicks;
  const pill = $("ep-state");
  pill.textContent = t.state;
  pill.className = `pill ${t.state}`;
  $("ep-name").textContent = `Episode ${t.episodeId}${t.bot ? ` · ${t.bot}` : ""}`;
  $("clock").textContent = clockText(ticks);
  $("clock-days").textContent = `day ${days(ticks)} of ${days(t.maxTicks).replace(/\.00$/, "")}`;
  $("clock-bar").style.width = `${Math.min(100, (ticks / t.maxTicks) * 100)}%`;
}

// ---- Everything else, every 30s -------------------------------------------------------------------------

let viewUrl = null;

function renderBot(bot) {
  // A paused bot has no view to show, and its timer stops answering.
  const paused = bot?.status && bot.status !== "active";
  const empty = $("view-empty");
  if (paused || !bot?.viewUrl) {
    if (viewUrl) $("view").removeAttribute("src");
    viewUrl = null;
    empty.hidden = false;
    empty.textContent = paused ? `The bot is ${bot.statusReason || bot.status}. Its view and timer come back when it runs.` : "Waiting for the bot's view…";
    return;
  }
  if (viewUrl !== bot.viewUrl) $("view").src = viewUrl = bot.viewUrl;
  empty.hidden = true;
}

function renderBuilds(results) {
  const builds = results?.builds ?? [];
  if (!builds.length) return;
  const max = Math.max(...builds.map((b) => b.bestTicks ?? 0), 1);
  const current = results.recent?.[0]?.build;
  $("builds").innerHTML = builds
    .map((b) => {
      const median = b.medianTicks ?? 0;
      const causes = b.topCauses.map((c) => `${esc(c.cause)} ×${c.count}`).join(", ");
      const extras = [
        b.survivedToCap ? `${b.survivedToCap} survived to the cap` : "",
        b.aiStops ? `AI stopped in ${b.aiStops}` : "",
        b.stalls ? `${b.stalls} stalled` : "",
      ].filter(Boolean).join(" · ");
      return `
        <div class="build${b.build === current ? " current" : ""}">
          <div class="name" title="${esc(b.build)}">${esc(b.build.slice(0, 12))}<small>${esc(b.model ?? "")} · ${esc(b.difficulty)}</small></div>
          <div class="track" title="median ${clockText(median)}, best ${clockText(b.bestTicks ?? 0)}">
            <div class="fill" style="width:${(median / max) * 100}%"></div>
            <div class="best" style="left:calc(${((b.bestTicks ?? 0) / max) * 100}% - 1px)"></div>
          </div>
          <div class="value">${clockText(median)}<small>${b.episodes} episode${b.episodes === 1 ? "" : "s"}</small></div>
        </div>
        <div class="build-meta">${causes ? `Died of: ${causes}` : ""}${causes && extras ? " · " : ""}${esc(extras)}</div>`;
    })
    .join("");
}

function renderEpisodes(results) {
  const recent = results?.recent ?? [];
  if (!recent.length) return;
  $("episodes").innerHTML = recent
    .slice(0, 8)
    .map((r) => {
      const cause = r.outcome === "died" ? (r.cause || "cause unknown").replace(new RegExp(`^${r.bot}\\s+`), "") : r.cause || "";
      return `<li><span class="out ${esc(r.outcome)}">${esc(r.outcome)}</span><span class="cause" title="${esc(cause)}">#${r.episode} ${esc(cause)}</span><span class="num">${clockText(r.survivedTicks)}</span></li>`;
    })
    .join("");
}

const stat = (value, label, bad = false) => `<div class="stat${bad ? " bad" : ""}"><b>${value}</b><span>${label}</span></div>`;

function renderSignals(s) {
  if (!s) return;
  const h = s.lastHour;
  $("signals").innerHTML = [
    stat(h.turns, "turns, last hour"),
    stat(s.turns24h, "turns, 24h"),
    stat(ms(h.p50LatencyMs), "median turn"),
    stat(usd(h.costPerTurnUsd), "model cost / turn"),
    stat(h.byKind.death, "deaths, last hour", h.byKind.death > 0),
    stat(h.byKind["goal stopped"], "AI gave up, last hour", h.byKind["goal stopped"] > 0),
  ].join("");
  $("sig-at").textContent = s.at ? `updated ${ago(s.at)}` : "";
  $("turns").innerHTML = s.recent
    .map((t) => `<li><span class="kind ${t.kind.replace(" ", "-")}">${esc(t.kind)}</span><span class="num">${ago(t.at)}</span><span class="num">${ms(t.latencyMs)} · ${usd(t.costUsd)}</span></li>`)
    .join("");
}

function spark(svg, values) {
  if (!values?.length) return (svg.innerHTML = "");
  const max = Math.max(...values, 1e-9), w = 300, h = 48, step = w / Math.max(1, values.length - 1);
  const pts = values.map((v, i) => [i * step, h - 2 - (v / max) * (h - 4)]);
  const line = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
  svg.innerHTML = `<path class="area" d="${line}L${w},${h}L0,${h}Z"/><path class="line" d="${line}"/>`;
}

function renderCost(c) {
  if (!c) return;
  $("cost").innerHTML = [
    stat(usd(c.modelUsd), "model"),
    stat(usd(c.computeUsd), "compute"),
    stat(usd(c.todayModelUsd), "model, today"),
  ].join("");
  spark($("cost-spark"), c.dailyModelUsd);
}

function renderPeople(p) {
  if (!p) return;
  $("quorum").textContent = `${p.active} ${p.active === 1 ? "person has" : "people have"} been here in the last ${p.activeDays} days, so a vote passes with ${p.threshold} yes vote${p.threshold === 1 ? "" : "s"} and more yes than no. Admins can overrule.`;
}

async function pollOverview() {
  try {
    const o = await getJSON("/api/overview");
    renderBot(o.bot);
    renderBuilds(o.results);
    renderEpisodes(o.results);
    renderSignals(o.signals);
    renderCost(o.cost);
    renderPeople(o.people);
    const errs = Object.entries(o.errors || {});
    $("errors").hidden = !errs.length;
    $("errors").textContent = errs.map(([k, e]) => `${k}: ${e}`).join(" · ");
  } catch (err) {
    $("errors").hidden = false;
    $("errors").textContent = String(err.message || err);
  }
}

pollLive();
pollOverview();
setInterval(pollLive, 2000);
setInterval(pollOverview, 30000);
setInterval(drawClock, 250);
