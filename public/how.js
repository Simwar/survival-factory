// "How it works": the loop as a ring of steps that plays itself, with live numbers from the factory.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : "–");
const clock = (ticks) => {
  const s = Math.floor((ticks ?? 0) / 20);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const svg = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

const ICONS = {
  play: svg('<path d="M4 20l9-9"/><path d="M14.5 4.5c3 0 5.5 2.5 5.5 5.5-1.8-.9-3.7-1.4-5.5-1.4S10.8 9.1 9 10c0-3 2.5-5.5 5.5-5.5z"/>'),
  trace: svg('<path d="M3 12h4l2-6 4 12 2-6h6"/>'),
  sentinel: svg('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
  vote: svg('<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 12.5l2.5 2.5L16 9.5"/>'),
  room: svg('<circle cx="9" cy="8" r="3"/><circle cx="17" cy="9" r="2.4"/><path d="M3 19c0-3 2.7-5 6-5s6 2 6 5"/><path d="M15.5 14.2c2.4.1 5 1.5 5 4.3"/>'),
  code: svg('<path d="M8 7l-5 5 5 5"/><path d="M16 7l5 5-5 5"/><path d="M13.5 5l-3 14"/>'),
  ship: svg('<path d="M5 17h14l-1.5 3h-11z"/><path d="M7 17V10h10v7"/><path d="M10 10V6h4v4"/><circle cx="9" cy="13.5" r=".6"/><circle cx="15" cy="13.5" r=".6"/>'),
  deploy: svg('<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/>'),
  measure: svg('<circle cx="12" cy="13" r="7"/><path d="M12 13V9.5"/><path d="M10 3h4"/><path d="M18.5 6.5l1.5-1.5"/>'),
};

const STEPS = [
  {
    icon: "play",
    title: "The bot plays",
    text: "A Claude bot gets one instruction: survive as long as you can. It sees only what a player could see, on a fresh copy of the same world each episode, until its first death or two Minecraft days.",
    feature: "Agent deployment, a custom container for the Minecraft server and timer, public ports for the 3D view",
    metric: (d) => (d.timer ? `Episode ${d.timer.episodeId} is ${d.timer.state}` : null),
  },
  {
    icon: "trace",
    title: "Every turn is traced",
    text: "Each model call, tool call and death is an OpenTelemetry span: what the bot saw, said and did, and what it cost.",
    feature: "Observability: traces, tokens and spend per agent",
    metric: (d) => (d.signals ? `${d.signals.turns24h} traces in the last 24 hours` : null),
  },
  {
    icon: "sentinel",
    title: "The sentinel files findings",
    text: "Every hour the sentinel reads the new traces, groups failures into issues it tracks across runs, and writes a fix prompt for each. A new issue becomes a GitHub issue.",
    feature: "A machine app reads the bot's traces through the Astropods API",
    metric: (d) => {
      const r = d.sentinel?.runs?.[0];
      return r ? `Last run read ${r.traces} traces${r.filed?.length ? ` and filed ${r.filed.length}` : ""}` : null;
    },
  },
  {
    icon: "vote",
    title: "You vote Build it",
    text: "Anyone signed in to Astropods votes, once per finding. Half the people active this week, and more yes than no, sends it to the coding agent.",
    feature: "Sign-in on agent apps, with a signed identity on every request",
    metric: (d) => (d.line ? `${d.line.findings.length} findings waiting for a vote` : null),
  },
  {
    icon: "room",
    title: "A room hands over the task",
    text: "A room watches the bot's repository. An approved finding becomes a task, and the room's overseer gives it to the agent whose job is to open pull requests.",
    feature: "Rooms, a GitHub observer, jobs and the agent mesh",
    metric: (d) => (d.line ? `${d.line.approved.length} with the coding agent now` : null),
  },
  {
    icon: "code",
    title: "The coding agent opens a PR",
    text: "In a sandbox it clones the repository, makes the smallest change that fixes the finding, runs the tests, and opens a pull request as its own GitHub App.",
    feature: "An agent with a sandbox, a Postgres store and secrets",
    metric: (d) => (d.line ? `${d.line.pulls.length} pull request${d.line.pulls.length === 1 ? "" : "s"} open` : null),
  },
  {
    icon: "ship",
    title: "You vote Ship it",
    text: "Passed pull requests board the release train. When the running episode ends they ship together as one push, so no survival run is cut short.",
    feature: "The factory, deployed as an Astropods agent app",
    metric: (d) => {
      const t = d.line?.train;
      if (!t) return null;
      return t.queued.length ? `${t.queued.length} on board, leaving ${t.departs}` : "Nothing on board yet";
    },
  },
  {
    icon: "deploy",
    title: "Astropods redeploys the bot",
    text: "Each push to the bot's main branch builds a new version and deploys it. The new bot starts a fresh episode.",
    feature: "GitHub builds and a deploy file",
    metric: (d) => (d.line ? `${d.line.merged.length} fix${d.line.merged.length === 1 ? "" : "es"} merged so far` : null),
  },
  {
    icon: "measure",
    title: "The timer compares builds",
    text: "Results are kept per build, on the same world and difficulty, and the Builds chart compares their median survival. Then the loop starts again.",
    feature: "Results saved in the factory's Redis store",
    metric: (d) => {
      const b = (d.results?.builds ?? []).filter((x) => x.medianTicks != null);
      if (!b.length) return null;
      const best = b.reduce((x, y) => (y.medianTicks > x.medianTicks ? y : x));
      return `Best median ${clock(best.medianTicks)}, build ${best.build.slice(0, 8)}, of ${b.length}`;
    },
  },
];

const FEATURES = [
  ["Agent deployments", "The bot, this page and the coding agent each deploy from a blueprint, with fixed CPU and memory where it matters."],
  ["Custom containers and stores", "The Minecraft server and timer run beside the bot. Redis keeps votes and the sentinel's memory; Postgres keeps the coding agent's conversations."],
  ["Public ports", "The bot's 3D view and its timer are open to anyone, with no sign-in."],
  ["Sign-in and access control", "Anyone signed in to Astropods opens this page. Each request carries a signed identity, so each person votes once."],
  ["Observability", "Every turn of the bot is traced, with its tokens and spend."],
  ["Machine apps", "The sentinel reads the bot's traces through the Astropods API with client credentials."],
  ["Rooms and the agent mesh", "A GitHub observer turns an approved finding into a room task, routed by job to the coding agent."],
  ["Sandboxes", "The coding agent clones the repository and runs the tests in isolation."],
  ["GitHub builds", "Every merge to the bot's main branch builds and redeploys it."],
  ["Secrets", "Model, GitHub and machine credentials, referenced from deploy files and never in the code."],
];

const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
let data = {};
let current = 0;
let playing = !reduced;
let timer = null;
let sparkAngle = -90;
let sparkAnim = null;
const STEP_MS = 5000;

const angleOf = (i) => -90 + (360 / STEPS.length) * i;

function placeSpark(deg) {
  const spark = document.getElementById("ring-spark");
  if (!spark) return;
  const r = (deg * Math.PI) / 180;
  spark.setAttribute("cx", String(300 + 240 * Math.cos(r)));
  spark.setAttribute("cy", String(300 + 240 * Math.sin(r)));
}

// The spark travels forward around the ring to the next step.
function moveSpark(to) {
  let target = angleOf(to);
  while (target < sparkAngle) target += 360;
  if (reduced) {
    sparkAngle = target;
    placeSpark(target);
    return;
  }
  const from = sparkAngle;
  const start = performance.now();
  const dur = Math.min(1400, 350 + (target - from) * 6);
  cancelAnimationFrame(sparkAnim);
  const frame = (now) => {
    const t = Math.min(1, (now - start) / dur);
    const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    sparkAngle = from + (target - from) * e;
    placeSpark(sparkAngle);
    if (t < 1) sparkAnim = requestAnimationFrame(frame);
    else sparkAngle %= 360;
  };
  sparkAnim = requestAnimationFrame(frame);
}

function renderCenter() {
  const s = STEPS[current];
  const metric = s.metric(data);
  const el = document.getElementById("ring-center");
  el.classList.remove("swap");
  void el.offsetWidth; // restart the fade
  el.classList.add("swap");
  el.innerHTML = `
    <span class="step-no">Step ${current + 1} of ${STEPS.length}</span>
    <h3>${esc(s.title)}</h3>
    <p>${esc(s.text)}</p>
    <p class="step-feat"><img src="/astro-mark.svg" alt="" width="14" height="12"> ${esc(s.feature)}</p>
    ${metric ? `<p class="step-live"><span class="dot"></span>${esc(metric)}</p>` : ""}`;
  document.querySelectorAll(".ring-node").forEach((n, i) => n.classList.toggle("on", i === current));
}

function go(i, fromUser = false) {
  current = (i + STEPS.length) % STEPS.length;
  moveSpark(current);
  renderCenter();
  if (fromUser) setPlaying(false);
}

function setPlaying(on) {
  playing = on;
  clearInterval(timer);
  // Advances only while the tab is open, so it starts where the visitor left it.
  if (on) timer = setInterval(() => !document.querySelector(".how")?.hidden && !document.hidden && go(current + 1), STEP_MS);
  const b = document.getElementById("loop-play");
  b.textContent = on ? "Pause" : "Play";
  b.setAttribute("aria-label", on ? "Pause the tour" : "Play the tour");
}

function renderStats() {
  const d = data;
  const chips = [
    d.timer && `<b>Episode ${num(d.timer.episodeId)}</b> ${esc(d.timer.state)}`,
    d.signals && `<b>${num(d.signals.turns24h)}</b> traces today`,
    d.line && `<b>${d.line.findings.length}</b> findings`,
    d.line && `<b>${d.line.pulls.length}</b> PRs open`,
    d.results?.builds?.length && `<b>${d.results.builds.length}</b> builds measured`,
  ].filter(Boolean);
  document.getElementById("how-stats").innerHTML = chips.map((c) => `<span class="stat-chip">${c}</span>`).join("");
}

/** New data from the factory's polls: refresh the numbers, not the animation. */
export function updateHow(next) {
  Object.assign(data, next);
  if (!document.getElementById("ring-center")) return;
  renderStats();
  const live = document.querySelector("#ring-center .step-live");
  const metric = STEPS[current].metric(data);
  if (live && metric) live.innerHTML = `<span class="dot"></span>${esc(metric)}`;
  else if (!live && metric) renderCenter();
}

export function initHow() {
  const nodes = document.getElementById("ring-nodes");
  nodes.innerHTML = STEPS.map((s, i) => {
    const a = (angleOf(i) * Math.PI) / 180;
    return `<button type="button" class="ring-node" data-i="${i}" style="--x:${50 + 40 * Math.cos(a)}%;--y:${50 + 40 * Math.sin(a)}%">
      <span class="node-icon">${ICONS[s.icon]}</span><span class="node-label">${esc(s.title)}</span></button>`;
  }).join("");
  nodes.addEventListener("click", (e) => {
    const b = e.target.closest(".ring-node");
    if (b) go(Number(b.dataset.i), true);
  });
  document.getElementById("loop-prev").addEventListener("click", () => go(current - 1, true));
  document.getElementById("loop-next").addEventListener("click", () => go(current + 1, true));
  document.getElementById("loop-play").addEventListener("click", () => setPlaying(!playing));

  document.getElementById("features").innerHTML = FEATURES.map(
    ([name, text], i) => `<div class="feature reveal" style="--d:${i * 50}ms"><img src="/astro-mark.svg" alt="" width="18" height="16"><b>${esc(name)}</b><p>${esc(text)}</p></div>`,
  ).join("");

  // Fade sections in as they scroll into view.
  const io = new IntersectionObserver((entries) => entries.forEach((e) => e.isIntersecting && e.target.classList.add("in")), { threshold: 0.15 });
  document.querySelectorAll(".how .reveal").forEach((el) => io.observe(el));

  placeSpark(sparkAngle);
  renderCenter();
  setPlaying(playing);
}
