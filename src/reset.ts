// A fresh start, for a launch. When FACTORY_RESET_ID changes, the factory forgets everything at boot: votes,
// decisions, people, predictions, flags, the train, the sentinel's ledger and runs.
//
// The episode results live in the bot's survival controller, so they go next: the next time the bot runs, the
// factory empties them, and keeps emptying them while the bot runs (a redeploy can record an aborted episode),
// until it sees the bot paused. A paused controller comes back with no results, so episodes count from 1 again
// when the bot is resumed. At that point the factory forgets once more what the run in between left behind,
// and the sentinel reads only traces from then on. Merged pull requests from before are left off the page.
import { botInfo, clearResults, timerResults } from "./bot";
import { forget } from "./memo";
import { startSentinelFrom } from "./sentinel/state";
import { setHistory } from "./since";
import { db, flushStore } from "./store";

const KEY = "factory:reset";
const STEP_MS = 60_000;

export interface Reset {
  id: string;
  startedAt: string;
  /** When the results were last emptied on the controller. */
  clearedAt?: string;
  /** When the bot was seen paused after that: the fresh start is complete. */
  doneAt?: string;
}

let current: Reset | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

export const resetStatus = () => current;

async function save(r: Reset): Promise<void> {
  current = r;
  await db.setJSON(KEY, r);
  setHistory(r.doneAt ?? r.startedAt, !r.doneAt);
}

/** At boot: start afresh if FACTORY_RESET_ID is new, and carry on with a fresh start under way. */
export async function freshStart(stepMs = STEP_MS): Promise<Reset | null> {
  const id = process.env.FACTORY_RESET_ID?.trim();
  const saved = await db.getJSON<Reset>(KEY);
  if (id && saved?.id !== id) {
    await flushStore();
    const at = new Date().toISOString();
    await save({ id, startedAt: at });
    await startSentinelFrom(at);
    console.log(`[reset] fresh start "${id}": everything is forgotten. The episode results are emptied when the bot next runs, until it is paused.`);
  } else if (saved) {
    await save(saved);
  }
  if (current && !current.doneAt && !timer) {
    timer = setInterval(() => void resetStep(), stepMs);
    void resetStep();
  }
  return current;
}

let stepping = false;

/** One check of a fresh start under way. Every minute until it is complete. */
export async function resetStep(): Promise<void> {
  const r = current;
  if (!r || r.doneAt || stepping) return;
  stepping = true;
  try {
    forget("bot");
    const bot = (await botInfo()).value;
    if (!bot) return;
    if (bot.status === "stopped") {
      if (!r.clearedAt) return; // paused before it ever ran: wait for a run
      const at = new Date().toISOString();
      await flushStore(); // what the run in between left: people, predictions, flags, sentinel runs
      await save({ ...r, doneAt: at });
      await startSentinelFrom(at);
      if (timer) clearInterval(timer);
      timer = null;
      console.log(`[reset] fresh start "${r.id}" complete: the bot is paused with no results, so its next episode is episode 1.`);
      return;
    }
    if (!bot.running || !bot.timerUrl) return;
    forget("timer:results");
    const res = await timerResults();
    if (!res.value || res.error) return; // the timer isn't answering yet
    const left = res.value.recent?.length ?? 0;
    if (r.clearedAt && !left && !res.value.builds?.length) return;
    await clearResults();
    await save({ ...r, clearedAt: new Date().toISOString() });
    console.log(`[reset] emptied the episode results (${left} there). Pause the bot to finish the fresh start.`);
  } catch (err) {
    console.error(`[reset] ${err instanceof Error ? err.message : err}`);
  } finally {
    stepping = false;
  }
}
