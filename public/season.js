// The Christmas edition: snow over the page and heavier snow over the bot's view, festive words, and a switch
// to turn the snow off. Only the page changes: the bot's world, and so the measurements, stay the same.
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const SNOW_KEY = "factory-snow";
let christmas = false;

export const isChristmas = () => christmas;

function snowfall(canvas, { density, size, wind }) {
  const ctx = canvas.getContext("2d");
  let flakes = [];
  let w = 0;
  let h = 0;
  let running = true;
  let frame = 0;

  const resize = () => {
    const box = canvas.getBoundingClientRect();
    const dpr = Math.min(2, devicePixelRatio || 1);
    w = box.width;
    h = box.height;
    canvas.width = Math.max(1, w * dpr);
    canvas.height = Math.max(1, h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = Math.round((w * h) / 10000 * density);
    flakes = Array.from({ length: n }, () => ({
      x: Math.random() * w,
      y: Math.random() * h,
      r: size * (0.4 + Math.random()),
      vy: 0.3 + Math.random() * 0.9,
      phase: Math.random() * Math.PI * 2,
      a: 0.35 + Math.random() * 0.55,
    }));
  };

  const draw = () => {
    if (!running) return;
    ctx.clearRect(0, 0, w, h);
    for (const f of flakes) {
      if (!reduced) {
        f.y += f.vy;
        f.phase += 0.01;
        f.x += Math.sin(f.phase) * 0.35 + wind;
        if (f.y > h + 4) {
          f.y = -4;
          f.x = Math.random() * w;
        }
        if (f.x > w + 4) f.x = -4;
        if (f.x < -4) f.x = w + 4;
      }
      ctx.globalAlpha = f.a;
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fillStyle = "#fff";
      ctx.fill();
    }
    if (!reduced) frame = requestAnimationFrame(draw);
  };

  resize();
  addEventListener("resize", resize);
  new ResizeObserver(resize).observe(canvas);
  draw();
  return {
    stop() {
      running = false;
      cancelAnimationFrame(frame);
      ctx.clearRect(0, 0, w, h);
    },
    start() {
      if (running) return;
      running = true;
      draw();
    },
  };
}

let falls = [];

function setSnow(on) {
  localStorage.setItem(SNOW_KEY, on ? "on" : "off");
  document.body.classList.toggle("no-snow", !on);
  const toggle = document.getElementById("snow-toggle");
  toggle.classList.toggle("off", !on);
  toggle.title = on ? "Turn the snow off" : "Let it snow";
  if (!falls.length && on) {
    falls = [
      snowfall(document.getElementById("snow"), { density: 0.6, size: 1.6, wind: 0.15 }),
      snowfall(document.getElementById("screen-snow"), { density: 2.2, size: 2.2, wind: 0.35 }),
    ];
  } else falls.forEach((f) => (on ? f.start() : f.stop()));
}

/** Turn the edition on: called once, with the season the server reports. */
export function applySeason(season) {
  christmas = season === "christmas";
  if (!christmas) return;
  document.body.classList.add("xmas");
  document.getElementById("edition").textContent = "Christmas edition";
  document.title = "Survival Factory: Christmas edition";
  for (const el of document.querySelectorAll("[data-xmas]")) el.textContent = el.dataset.xmas;
  const toggle = document.getElementById("snow-toggle");
  toggle.hidden = false;
  toggle.addEventListener("click", () => setSnow(document.body.classList.contains("no-snow")));
  setSnow(localStorage.getItem(SNOW_KEY) !== "off");
}
