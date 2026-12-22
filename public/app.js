import { initHow, updateHow } from "/how.js";
import { applySeason, isChristmas } from "/season.js";
import { nextAnchor, ticksAt, TICKS_PER_SEC } from "/clock.js";

const $ = (id) => document.getElementById(id);

// ---- Tabs: #live, #line, #how ----------------------------------------------------------------------------

const TABS = ["live", "line", "how"];
function showTab() {
  const tab = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : "live";
  document.querySelectorAll("[data-tab]").forEach((el) => (el.hidden = el.dataset.tab !== tab));
  document.querySelectorAll(".tabs a").forEach((a) => a.classList.toggle("on", a.getAttribute("href") === `#${tab}`));
}
addEventListener("hashchange", showTab);
showTab();
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// A number from the bot or its timer, as a number or "–": never markup, whatever the bot sends.
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : "–");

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

// When the sign-in session lapses, the platform's load balancer answers with a redirect to the login page,
// which a fetch cannot follow (it surfaces as "Failed to fetch"). Not following redirects makes that visible.
const EXPIRED = "Your sign-in has expired. Reload the page to sign in again.";

// Each request after the session lapses starts a new sign-in at the load balancer and replaces its sign-in
// cookie, so a sign-in finished in this or another tab can fail with 401. So polling stops at the first sign.
const timers = [];
let expired = false;

function every(fn, ms) {
  timers.push(setInterval(fn, ms));
}

document.getElementById("sign-in-again")?.addEventListener("click", () => location.assign("/"));

function signedOut() {
  if (!expired) {
    expired = true;
    timers.forEach(clearInterval);
    const bar = $("session");
    if (bar) bar.hidden = false;
  }
  return new Error(EXPIRED);
}

async function getJSON(path) {
  if (expired) throw new Error(EXPIRED);
  const res = await fetch(path, { headers: { Accept: "application/json" }, redirect: "manual" });
  if (res.type === "opaqueredirect") throw signedOut();
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return res.json();
}

// ---- Who is here ----------------------------------------------------------------------------------------

let me = null;

getJSON("/api/me")
  .then(({ viewer, season }) => {
    applySeason(season);
    if (lastResults) renderSign(lastResults); // its words depend on the season
    me = viewer;
    $("who").innerHTML = viewer
      ? `Signed in as <b>${esc(viewer.name || viewer.email || viewer.id)}</b>${viewer.admin ? '<span class="admin">admin</span>' : ""}`
      : "Not signed in";
    $("admin").hidden = !viewer?.admin;
    pollLine();
  })
  .catch(() => {});

async function postJSON(path, body) {
  if (expired) throw new Error(EXPIRED);
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Factory": "1" },
    body: JSON.stringify(body),
    redirect: "manual",
  });
  if (res.type === "opaqueredirect") throw signedOut();
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `${path} answered ${res.status}`);
  return out;
}

// ---- The live timer -------------------------------------------------------------------------------------

let live = null; // { timer, anchor }: the last reading, and where the clock counts from (clock.js)

async function pollLive() {
  try {
    const { timer, game, watching } = await getJSON("/api/live");
    if (timer) live = { timer, anchor: nextAnchor(live?.anchor, timer, Date.now()) };
    renderWatching(watching);
    $("flag").hidden = !(me && timer?.state === "running");
    updateHow({ timer });
    renderGame(game, timer);
  } catch {}
}

// ---- The bot right now ----------------------------------------------------------------------------------

const HOSTILE = new Set(["zombie", "husk", "drowned", "skeleton", "stray", "creeper", "spider", "cave_spider", "witch", "enderman", "slime", "phantom", "pillager", "vindicator", "zombie_villager", "silverfish", "bogged", "breeze"]);
const words = (id) => String(id ?? "").replace(/^minecraft:/, "").replace(/_/g, " ");

function meter(bar, label, value, max = 20) {
  const v = Math.max(0, Math.min(max, Number(value) || 0));
  $(bar).style.width = `${(v / max) * 100}%`;
  $(label).textContent = `${v}/${max}`;
}

function renderGame(game, timer) {
  const s = game?.state;
  // Only a live state from the bot in the running episode: a stopped bot's last state would mislead.
  const fresh = s && game.playing && game.stateAt && Date.now() - new Date(game.stateAt).getTime() < 30_000 && timer?.playing;
  // The panel stays in place and says why it's empty, so the page keeps its shape while the bot is away.
  $("now").classList.toggle("off", !fresh);
  $("hud-vitals").hidden = !fresh;
  if (!fresh) {
    const stopped = lastBot?.running === false;
    $("now-off").textContent = stopped
      ? `The bot is ${lastBot.status}. Its health, inventory and actions show here again when it runs.`
      : timer && !timer.playing
        ? "Between episodes: a new world is being made, and the bot joins it in a moment."
        : "Waiting for the bot's live state…";
    return;
  }

  const g = s.gameplay ?? {};
  meter("hp-bar", "hp", g.health);
  meter("food-bar", "food", g.hunger);
  const held = s.inventory?.equipment?.mainHand;
  $("hud-vitals").innerHTML = `<span class="${g.health <= 6 ? "low" : ""}">HP ${num(g.health)}/20</span><span class="${g.hunger <= 6 ? "low" : ""}">Food ${num(g.hunger)}/20</span><span>Holding ${esc(held ? words(held) : "nothing")}</span>`;

  const a = s.action ?? {};
  const kind = $("doing-kind");
  kind.textContent = a.kind || "–";
  kind.className = `pill ${a.kind || ""}`;
  $("doing").textContent = a.current || "–";
  $("where").textContent = [g.timeLabel, words(g.biome), g.weather && g.weather !== "Clear" ? g.weather.toLowerCase() : "", g.position ? `at ${Math.round(g.position.x)}, ${Math.round(g.position.y)}, ${Math.round(g.position.z)}` : ""].filter(Boolean).join(" · ");
  const nearby = [...new Set(s.nearby ?? [])];
  $("nearby").innerHTML = nearby.length ? `Nearby: ${nearby.map((t) => `<span class="${HOSTILE.has(t) ? "hostile" : ""}">${esc(words(t))}</span>`).join(", ")}` : "Nothing nearby";

  const eq = s.inventory?.equipment ?? {};
  const armor = ["helmet", "chestplate", "leggings", "boots"].map((k) => eq[k]).filter(Boolean).map(words);
  $("equipment").textContent = `Holding ${eq.mainHand ? words(eq.mainHand) : "nothing"} · Armor: ${armor.length ? armor.join(", ") : "none"}`;
  const items = Object.entries(s.inventory?.counts ?? {}).sort((x, y) => y[1] - x[1]);
  $("inv").innerHTML = items.length ? items.map(([id, n]) => `<li>${esc(words(id))}<b>${num(n)}</b></li>`).join("") : '<li class="muted">empty</li>';

  $("feed").innerHTML = (game.feed ?? []).length
    ? game.feed
        .map((f) => `<li><span class="when">${ago(f.at)}</span>${f.kind === "tool" ? `<span><span class="tool">${esc(f.tool)}</span> <span class="args">${esc(f.text)}</span></span>` : `<span class="said">“${esc(f.text)}”</span>`}</li>`)
        .join("")
    : '<li class="muted">Nothing yet this episode.</li>';
}

function drawClock() {
  if (!live) return;
  const t = live.timer;
  // Between polls, a running episode advances 20 ticks a second, and never goes back for an old reading.
  const ticks = ticksAt(live.anchor, Date.now(), t.maxTicks);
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
let lastBot = null;

function renderBot(bot) {
  lastBot = bot;
  // A stopped bot has no view to show, and its timer stops answering.
  const stopped = bot?.running === false;
  const empty = $("view-empty");
  if (stopped || !bot?.viewUrl) {
    if (viewUrl) $("view").removeAttribute("src");
    viewUrl = null;
    empty.hidden = false;
    empty.textContent = stopped ? `The bot is ${bot.status}. Its view and timer come back when it runs again.` : "Waiting for the bot's view…";
    return;
  }
  if (viewUrl !== bot.viewUrl) $("view").src = viewUrl = bot.viewUrl;
  empty.hidden = true;
}

// The worlds the bot has played. Results are kept per seed: builds compare only on the same world.
const WORLDS = { "31415926": "flower forest", "2405702833391291295": "snowy taiga" };
const worldName = (seed) => WORLDS[seed] ?? `seed ${seed}`;

// The board: how often the bot lasted the full episode (two Minecraft days) in the world it plays now.
const SNOWY = "2405702833391291295";
let lastResults = null;

function renderSign(results) {
  lastResults = results;
  const w = results?.worlds?.[results.currentSeed];
  const el = $("sign");
  if (!w) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  const santa = isChristmas() && w.seed === SNOWY;
  $("sign-head").textContent = isChristmas() ? "North Pole Workshop" : "Survival board";
  $("sign-title").textContent = santa ? "Santa has survived Christmas" : "The bot has lasted two full days";
  const num = $("sign-num");
  if (num.textContent !== String(w.survived)) {
    num.textContent = String(w.survived);
    num.classList.remove("flip");
    void num.offsetWidth; // restart the flip
    num.classList.add("flip");
  }
  $("sign-unit").textContent = w.survived === 1 ? "time" : "times";
  $("sign-foot").textContent = `in ${w.attempts} ${w.attempts === 1 ? "try" : "tries"} in the ${worldName(w.seed)} · best run ${clockText(w.bestTicks)}`;
}

function renderBuilds(results) {
  if (!results) return; // keep what is shown until the timer answers
  const builds = results.builds ?? [];
  const saved = results.savedAt ? `<p class="hint">The bot is stopped: these are the results saved ${ago(results.savedAt)}.</p>` : "";
  if (!builds.length) {
    $("builds").innerHTML = '<p class="muted">No finished episodes yet.</p>';
    return;
  }
  const max = Math.max(...builds.map((b) => b.bestTicks ?? 0), 1);
  const current = results.recent?.[0]?.build;
  $("builds").innerHTML = builds
    .map((b) => {
      const median = b.medianTicks ?? 0;
      const causes = b.topCauses.map((c) => `${esc(c.cause)} ×${c.count}`).join(", ");
      const extras = [
        b.survivedToCap ? `${b.survivedToCap} survived to the cap` : "",
        b.aiStops ? `AI stopped in ${b.aiStops}` : "",
        b.stalls ? `${num(b.stalls)} stalled` : "",
      ].filter(Boolean).join(" · ");
      return `
        <div class="build${b.build === current ? " current" : ""}">
          <div class="name" title="${esc(b.build)} · seed ${esc(b.seed)}">${esc(b.build.slice(0, 12))}<small>${esc(worldName(b.seed))} · ${esc(b.difficulty)}</small></div>
          <div class="track" title="median ${clockText(median)}, best ${clockText(b.bestTicks ?? 0)}">
            <div class="fill" style="width:${(median / max) * 100}%"></div>
            <div class="best" style="left:calc(${((b.bestTicks ?? 0) / max) * 100}% - 1px)"></div>
          </div>
          <div class="value">${clockText(median)}<small>${num(b.episodes)} episode${b.episodes === 1 ? "" : "s"}</small></div>
        </div>
        <div class="build-meta">${causes ? `Died of: ${causes}` : ""}${causes && extras ? " · " : ""}${esc(extras)}</div>`;
    })
    .join("") + saved;
}

function renderEpisodes(results) {
  if (!results) return;
  const recent = results.recent ?? [];
  if (!recent.length) {
    $("episodes").innerHTML = '<li class="muted">None yet.</li>';
    return;
  }
  $("episodes").innerHTML = recent
    .slice(0, 6)
    .map((r) => {
      const cause = r.outcome === "died" ? (r.cause || "cause unknown").replace(new RegExp(`^${r.bot}\\s+`), "") : r.cause || "";
      return `<li><span class="out ${esc(r.outcome)}">${esc(r.outcome)}</span><span class="cause" title="${esc(cause)}">#${num(r.episode)} ${esc(cause)}</span><span class="num">${clockText(r.survivedTicks)}</span></li>`;
    })
    .join("");
}

const stat = (value, label, bad = false) => `<div class="stat${bad ? " bad" : ""}"><b>${value}</b><span>${label}</span></div>`;

// Model ids as people say them: claude-sonnet-5-5 is Claude Sonnet 5.5.
const prettyModel = (id) =>
  String(id ?? "")
    .split("-")
    .reduce((out, part) => (/^\d+$/.test(part) && /\d$/.test(out) ? `${out}.${part}` : `${out} ${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`), "")
    .trim();

// What the bot's thinking costs, in plain words. The traces behind it stay in Astropods.
function renderThinking(s, c, results) {
  const model = results?.recent?.[0]?.model;
  $("think-model").textContent = model ? prettyModel(model) : "";
  $("thinking").innerHTML = [
    stat(usd(c?.todayModelUsd), "spent thinking today"),
    stat(usd(s?.lastHour?.modelCostUsd), "in the last hour"),
    stat(s?.lastHour?.turns ?? "–", "thinking sessions, last hour"),
  ].join("");
  if (c) spark($("cost-spark"), c.dailyModelUsd);
  $("think-30d").textContent = c ? `${usd(c.modelUsd)} over the last 30 days` : "";
  const gaveUp = s?.lastHour?.byKind?.["goal stopped"] ?? 0;
  $("think-warn").hidden = !gaveUp;
  $("think-warn").textContent = gaveUp ? `Its AI gave up its goal ${gaveUp === 1 ? "once" : `${gaveUp} times`} in the last hour: after that only its reflexes act.` : "";
}

function spark(svg, values) {
  if (!values?.length) return (svg.innerHTML = "");
  const max = Math.max(...values, 1e-9), w = 300, h = 48, step = w / Math.max(1, values.length - 1);
  const pts = values.map((v, i) => [i * step, h - 2 - (v / max) * (h - 4)]);
  const line = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
  svg.innerHTML = `<path class="area" d="${line}L${w},${h}L0,${h}Z"/><path class="line" d="${line}"/>`;
}

function renderPeople(p) {
  if (!p) return;
  $("quorum").textContent = `${p.active} ${p.active === 1 ? "person has" : "people have"} been here in the last ${p.activeMinutes} minutes, so a vote passes with ${p.threshold} yes vote${p.threshold === 1 ? "" : "s"} and more yes than no. Admins can overrule.`;
}

// ---- The production line --------------------------------------------------------------------------------

const VERB = { finding: ["Build it", "Not now"], pr: ["Ship it", "Not yet"] };

let trainInfo = null;

function decidedText(d) {
  const what = d.outcome === "passed" ? "Passed" : "Rejected";
  const how = d.by === "admin" ? "by an admin" : `by vote, ${Number(d.yes)} to ${Number(d.no)}`;
  if (d.status === "queued") return `<p class="decided queued">${what} ${how}. On the release train: it ships ${esc(trainInfo?.departs ?? "when the running episode ends")}.</p>`;
  if (d.status === "failed") return `<p class="decided failed">${what} ${how}, but GitHub refused: ${esc(d.error)}</p>`;
  if (d.status === "acting") return `<p class="decided">${what} ${how}. Updating GitHub…</p>`;
  return `<p class="decided">${what} ${how}.</p>`;
}

function votesHtml(item) {
  const t = item.tally;
  const [yesLabel, noLabel] = VERB[item.kind];
  const d = t.decision;
  const failed = d?.status === "failed";
  const overrule = me?.admin && (!d || failed)
    ? `<div class="overrule"><button data-overrule="passed">${failed ? "Retry" : "Pass now"}</button>${failed ? "" : '<button data-overrule="rejected">Reject</button>'}</div>`
    : "";
  if (d && !failed) return decidedText(d);
  const pct = Math.min(100, (t.yes / Math.max(1, t.threshold)) * 100);
  const canVote = !!me && !d;
  return `${d ? decidedText(d) : ""}
    <div class="votes">
      <div class="bar" title="${t.yes} of ${t.threshold} yes needed"><span style="width:${pct}%"></span></div>
      <span class="tally">${t.yes}/${t.threshold} yes · ${t.no} no</span>
      <button class="yes${t.mine === "yes" ? " on" : ""}" data-vote="yes" ${canVote ? "" : "disabled"}>${yesLabel}</button>
      <button class="no${t.mine === "no" ? " on" : ""}" data-vote="no" ${canVote ? "" : "disabled"}>${noLabel}</button>
    </div>${overrule}`;
}

function card(item, extra = "") {
  return `<li class="card" data-kind="${item.kind}" data-number="${item.number}">
    <a class="title" href="${esc(item.url)}" target="_blank" rel="noopener">${esc(item.title)}</a>
    <span class="meta">#${item.number} · ${item.byBot ? "the coding agent" : esc(item.author)} · ${ago(item.mergedAt || item.createdAt)}</span>
    ${item.summary ? `<p class="summary">${esc(item.summary)}</p>` : ""}
    ${extra}
  </li>`;
}

function prFlags(pr) {
  const flags = [];
  if (pr.fixes?.length) flags.push(`<span class="flag ok">fixes ${pr.fixes.map((n) => `#${n}`).join(", ")}</span>`);
  if (pr.mergeable === "dirty") flags.push('<span class="flag bad">conflicts</span>');
  else if (pr.mergeable === "unstable") flags.push('<span class="flag bad">checks failing</span>');
  else if (pr.mergeable === "blocked") flags.push('<span class="flag wait">blocked</span>');
  return flags.length ? `<div>${flags.join(" ")}</div>` : "";
}

// Where an approved finding is: the coding agent has it, or its pull request is open, merged or closed.
function approvedStatus(f) {
  const d = f.tally?.decision;
  const pr = (f.linked ?? []).find((p) => p.state === "open" || p.state === "draft") ?? f.linked?.[0];
  if (pr) {
    const what = {
      open: "is open. Vote <b>Ship it</b> on it under Pull requests.",
      draft: "is a draft: the coding agent is still working on it.",
      merged: "is merged.",
      closed: "was closed without merging.",
    }[pr.state];
    return `<p class="agent ${pr.state}"><a href="${esc(pr.url)}" target="_blank" rel="noopener">Pull request #${pr.number}</a> ${what}</p>`;
  }
  const since = d?.at ? Date.now() - new Date(d.at).getTime() : null;
  if (since !== null && since > 60 * 60_000) {
    return `<p class="agent stalled">Approved ${ago(d.at)} and no pull request yet. The coding agent may have stopped; an admin can check its room.</p>`;
  }
  return `<p class="agent working"><span class="pulse"></span>The coding agent has this task and opens a pull request when the fix is ready.${d?.at ? ` Approved ${ago(d.at)}.` : ""}</p>`;
}

function fill(id, items, render, empty) {
  $(id).innerHTML = items.length ? items.map(render).join("") : `<li class="empty">${empty}</li>`;
}

function renderTrain(t) {
  const el = $("train");
  trainInfo = t;
  if (!t || !t.queued.length) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  const list = t.queued.map((n) => `#${n}`).join(", ");
  const name = isChristmas() ? "Santa's sleigh" : "Release train";
  // GitHub's answer when the last try failed: for admins, who can fix the repository's settings.
  const refused = me?.admin && t.last?.error && t.last.retryAt && Date.parse(t.last.retryAt) > Date.now() ? `<br><small>Last try: ${esc(t.last.error)}</small>` : "";
  el.innerHTML = `<b>${name}</b>: ${list} ${t.queued.length === 1 ? "ships" : "ship together"} ${esc(t.departs)}.${me?.admin ? ' <button type="button" data-ship-now>Ship now</button>' : ""}${refused}`;
}

function renderLine(l) {
  renderTrain(l.train);
  fill("findings", l.findings, (f) => card(f, votesHtml(f)), "No findings yet. The sentinel files them from the bot's traces.");
  fill("approved", l.approved, (f) => card(f, approvedStatus(f)), "Nothing approved yet.");
  fill("pulls", l.pulls, (p) => card(p, prFlags(p) + votesHtml(p)), l.drafts.length ? `${l.drafts.length} draft${l.drafts.length === 1 ? "" : "s"} still being written.` : "No pull requests open.");
  fill("merged", l.merged, (p) => card(p), "Nothing merged yet.");
  const notes = [];
  for (const s of l.superseded ?? []) notes.push(`#${s.number} is hidden: #${s.by} fixes the same finding and is newer.`);
  if (l.outside) notes.push(`${l.outside} pull request${l.outside === 1 ? "" : "s"} from outside contributors ${l.outside === 1 ? "is" : "are"} not shown: only the coding agent's and the maintainers' can be voted on.`);
  $("outside").hidden = !notes.length;
  $("outside").textContent = notes.join(" ");
  // The tab says how much is waiting for a vote, so nobody has to scroll to find out.
  const waiting = [...l.findings, ...l.pulls].filter((i) => !i.tally?.decision || i.tally.decision.status === "failed").length;
  $("tab-line-badge").textContent = waiting || "";
  $("cta-count").textContent = waiting ? `(${waiting} waiting)` : "";
  updateHow({ line: l });
  $("tab-line-badge").title = waiting ? `${waiting} waiting for a vote` : "";
  $("n-findings").textContent = l.findings.length || "";
  $("n-approved").textContent = l.approved.length || "";
  $("n-pulls").textContent = l.pulls.length || "";
  renderPeople(l.people);
  if (l.error) showError(`github: ${l.error}`);
}

async function pollLine() {
  try {
    renderLine(await getJSON("/api/line"));
  } catch (err) {
    showError(String(err.message || err));
  }
}

document.querySelector(".line").addEventListener("click", async (e) => {
  const ship = e.target.closest("button[data-ship-now]");
  if (ship) {
    if (!confirm("Ship the queued pull requests now, without waiting for the episode to end? The bot redeploys and the running episode is cut short.")) return;
    ship.disabled = true;
    try {
      await postJSON("/api/admin/ship-now", {});
    } catch (err) {
      alert(err.message || err);
    } finally {
      pollLine();
    }
    return;
  }
  const button = e.target.closest("button[data-vote], button[data-overrule]");
  if (!button) return;
  const el = button.closest(".card");
  const target = { kind: el.dataset.kind, number: Number(el.dataset.number) };
  button.disabled = true;
  try {
    if (button.dataset.vote) {
      // A second click on your own vote takes it back.
      const vote = button.classList.contains("on") ? null : button.dataset.vote;
      await postJSON("/api/vote", { ...target, vote });
    } else {
      const outcome = button.dataset.overrule;
      if (!confirm(`${outcome === "passed" ? "Pass" : "Reject"} #${target.number} now, whatever the votes?`)) return;
      await postJSON("/api/overrule", { ...target, outcome });
    }
  } catch (err) {
    alert(err.message || err);
  } finally {
    button.disabled = false;
    pollLine();
  }
});

$("admin").addEventListener("click", async (e) => {
  const button = e.target.closest("button[data-admin]");
  if (!button) return;
  const action = button.dataset.admin;
  const question = {
    "new-episode": "End the running episode and start a new world?",
    "clear-results": "Forget every episode result? This cannot be undone.",
    "run-sentinel": "Run the sentinel on the bot's new traces now? It calls the model and can file findings.",
  }[action];
  if (!confirm(question)) return;
  button.disabled = true;
  try {
    await postJSON(`/api/admin/${action}`, {});
    $("admin-msg").textContent = { "new-episode": "A new world is being made.", "clear-results": "Results cleared.", "run-sentinel": "The sentinel is running. It takes a few minutes." }[action];
    if (action === "run-sentinel") pollSentinel();
    pollOverview();
  } catch (err) {
    $("admin-msg").textContent = String(err.message || err);
  } finally {
    button.disabled = false;
  }
});

// ---- The sentinel ---------------------------------------------------------------------------------------

function runLine(r) {
  const filed = r.filed.length ? r.filed.map((f) => `<a href="${esc(f.url)}" target="_blank" rel="noopener">#${f.number}</a>`).join(" ") : "";
  return `<li><span class="num">${ago(r.at)}</span><span>${esc(r.status)}</span><span>${r.traces} traces${filed ? ` · filed ${filed}` : ""}</span></li>`;
}

async function pollSentinel() {
  let s;
  try {
    s = await getJSON("/api/sentinel");
  } catch {
    return;
  }
  updateHow({ sentinel: s });
  if (!s.enabled) {
    $("sentinel-last").innerHTML = '<p class="muted">Off: the factory has no GitHub token or machine app secret.</p>';
    return;
  }
  const next = s.nextAt ? Math.max(0, Math.round((new Date(s.nextAt).getTime() - Date.now()) / 60000)) : null;
  $("sentinel-next").textContent = s.running ? "running now" : next !== null ? `every ${s.intervalMin} min · next in ${next} min` : `every ${s.intervalMin} min`;
  const [last, ...older] = s.runs;
  if (s.running) {
    $("sentinel-last").innerHTML = `<span class="status running">running</span>Reading the bot's new traces with ${esc(s.model ?? "no model")}…`;
  } else if (!last) {
    $("sentinel-last").innerHTML = '<p class="muted">No run yet.</p>';
  } else {
    const filed = last.filed.map((f) => `<li><a href="${esc(f.url)}" target="_blank" rel="noopener">#${f.number}</a> ${esc(f.title)}</li>`).join("");
    $("sentinel-last").innerHTML = `<span class="status ${esc(last.status)}">${esc(last.status)}</span>${ago(last.at)} · ${last.traces} traces · ${last.findings} findings
      <p>${esc(last.summary || last.error || "")}</p>${filed ? `<p>Filed:</p><ul>${filed}</ul>` : ""}`;
  }
  $("sentinel-runs").innerHTML = (s.running ? s.runs : older).slice(0, 4).map(runLine).join("");
}

// ---- Elves watching ---------------------------------------------------------------------------------------

function renderWatching(n) {
  const el = $("watching");
  el.hidden = !n;
  el.textContent = isChristmas() ? `${n} ${n === 1 ? "elf" : "elves"} watching` : `${n} watching`;
}

// ---- Predictions --------------------------------------------------------------------------------------------

let prediction = null;

function renderPredict(p) {
  prediction = p;
  const el = $("predict");
  el.hidden = !p?.episode;
  if (!p?.episode) return;
  const who = isChristmas() ? "Santa" : "the bot";
  // Two minutes into an episode its predictions lock and the next one opens.
  const ask = p.underWay
    ? `Episode ${p.underWay.episode} is under way. How long will ${who} last in the next one, episode ${p.episode}?`
    : `How long will ${who} last in episode ${p.episode}?`;
  $("predict-q").textContent = p.open ? ask : `Episode ${p.episode} is under way: predictions are locked.`;
  $("predict-lock").textContent = p.open && p.locksInSec != null ? `locks ${p.locksInSec > 60 ? "two minutes into the episode" : `in ${p.locksInSec}s`}` : "";
  const total = p.buckets.reduce((n, b) => n + b.count, 0) || 1;
  $("predict-options").innerHTML = p.buckets
    .map(
      (b) => `<button type="button" class="opt${p.mine === b.key ? " on" : ""}" data-bucket="${b.key}" ${p.open && me ? "" : "disabled"}>
        <span class="opt-bar" style="width:${(b.count / total) * 100}%"></span><span class="opt-label">${esc(b.label)}</span><span class="opt-count">${b.count}</span></button>`,
    )
    .join("");
  const last = p.last;
  const label = (k) => p.buckets.find((b) => b.key === k)?.label ?? "";
  const yours = p.underWay?.mine ? `Your pick for episode ${p.underWay.episode}: ${label(p.underWay.mine).toLowerCase()}. ` : "";
  $("predict-last").textContent =
    yours +
    (last
      ? last.bucket
        ? `Episode ${last.episode}: ${label(last.bucket).toLowerCase()} (${clockText(last.survivedTicks)}). ${last.winners} of ${last.players} got it right.`
        : `Episode ${last.episode} didn't count: it stalled or was cut short.`
      : "");
  $("leaders").innerHTML = p.top.length
    ? p.top.map((t, i) => `<li class="${t.me ? "me" : ""}"><span class="rank">${i + 1}</span><span>${esc(t.elf)}</span><b>${t.points}</b></li>`).join("")
    : '<li class="muted">No points yet: make the first prediction.</li>';
  $("predict-me").textContent = p.me ? `You are ${p.me.elf}: ${p.me.points} point${p.me.points === 1 ? "" : "s"}${p.me.rank ? `, #${p.me.rank}` : ""}.` : "";
}

async function pollPredict() {
  try {
    renderPredict(await getJSON("/api/predict"));
  } catch {}
}

$("predict-options").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-bucket]");
  if (!b || !prediction) return;
  b.disabled = true;
  try {
    renderPredict(await postJSON("/api/predict", { episode: prediction.episode, bucket: b.dataset.bucket }));
  } catch (err) {
    alert(err.message || err);
    pollPredict();
  }
});

// ---- Something's wrong? -------------------------------------------------------------------------------------

function flagToast(text) {
  const t = $("flag-toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(flagToast.timer);
  flagToast.timer = setTimeout(() => (t.hidden = true), 7000);
}

$("flag-btn").addEventListener("click", () => ($("flag-menu").hidden = !$("flag-menu").hidden));
$("flag-menu").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-reason]");
  if (!b) return;
  $("flag-menu").hidden = true;
  try {
    const { moment: m } = await postJSON("/api/flag", { reason: b.dataset.reason });
    const more = Math.max(0, m.needed - m.flaggers);
    flagToast(
      m.status === "queued"
        ? `Thanks! ${m.flaggers} ${m.flaggers === 1 ? "person" : "people"} flagged this moment. The sentinel will look at it in about ten minutes.`
        : `Thanks! ${more} more ${more === 1 ? "person" : "people"} flagging this moment and the sentinel takes a look.`,
    );
    pollMoments();
  } catch (err) {
    flagToast(String(err.message || err));
  }
});

const MOMENT_STATUS = {
  collecting: "waiting for one more flag",
  queued: "the sentinel will look soon",
  investigating: "the sentinel is looking",
  filed: "filed as a finding",
  matched: "matched an open finding",
  nothing: "the sentinel found nothing wrong",
  full: "the board is full: try again later",
  skipped: "skipped: today's investigations are used up",
  failed: "the investigation failed",
};

async function pollMoments() {
  let r;
  try {
    r = await getJSON("/api/flags");
  } catch {
    return;
  }
  $("moments").innerHTML = r.moments.length
    ? r.moments
        .map((m) => {
          const link = m.issue ? ` <a href="${esc(m.url || `#line`)}" target="_blank" rel="noopener">#${m.issue}</a>` : "";
          return `<li><span class="num">ep ${m.episode} · ${esc(m.at)}</span><span>${esc(m.reasons)} · ${m.flaggers} flag${m.flaggers === 1 ? "" : "s"}${m.mine ? " · yours" : ""}</span><span class="st ${m.status}">${esc(MOMENT_STATUS[m.status] ?? m.status)}${link}</span></li>`;
        })
        .join("")
    : '<li class="muted">Nobody has flagged a moment yet.</li>';
}

function showError(text) {
  $("errors").hidden = false;
  $("errors").textContent = text;
}

async function pollOverview() {
  try {
    const o = await getJSON("/api/overview");
    renderBot(o.bot);
    renderBuilds(o.results);
    renderSign(o.results);
    renderEpisodes(o.results);
    renderThinking(o.signals, o.cost, o.results);
    renderPeople(o.people);
    updateHow({ signals: o.signals, results: o.results });
    const errs = Object.entries(o.errors || {});
    $("errors").hidden = !errs.length;
    $("errors").textContent = errs.map(([k, e]) => `${k}: ${e}`).join(" · ");
  } catch (err) {
    $("errors").hidden = false;
    $("errors").textContent = String(err.message || err);
  }
}

initHow();
pollLive();
pollOverview();
every(pollLive, 2000);
every(pollOverview, 30000);
every(pollLine, 20000);
pollSentinel();
every(pollSentinel, 30000);
pollPredict();
every(pollPredict, 5000);
pollMoments();
every(pollMoments, 30000);
setInterval(drawClock, 250);
