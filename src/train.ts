// The release train. A pull request that passes "Ship it" is queued, not merged. When the running episode
// ends, every queued pull request ships together as one push to the default branch, so the bot gets one
// new build and one redeploy, and no survival run is cut short. While the bot is paused it waits: a paused
// deployment can't be redeployed. Admins can ship at once.
import { botInfo, timerResults, timerState } from "./bot";
import { board, comment, gh, GitHubError, REPO } from "./github";
import { record } from "./audit";
import { db, type Decision } from "./store";

const QUEUE = "train:queue"; // pull request numbers, in the order they passed
const LAST = "train:last";
const FACTORY_URL = process.env.FACTORY_URL?.replace(/\/+$/, "");
const factory = FACTORY_URL ? `the [Survival Factory](${FACTORY_URL})` : "the Survival Factory";
const BRANCH = process.env.BOT_BRANCH || "main";

export interface Departure {
  at: string;
  trigger: "episode-end" | "admin";
  /** The episode that had just ended, when the train left at an episode's end. */
  afterEpisode?: number;
  sha?: string;
  shipped: number[];
  conflicts: number[];
  error?: string;
}

const prKey = (n: number) => `pr:${n}`;

export async function queued(): Promise<number[]> {
  return (await db.getJSON<number[]>(QUEUE)) ?? [];
}

/** Put a pull request that passed on the train. */
export async function enqueue(number: number): Promise<void> {
  const q = await queued();
  if (!q.includes(number)) await db.setJSON(QUEUE, [...q, number]);
}

async function dequeue(numbers: number[]): Promise<void> {
  const q = await queued();
  await db.setJSON(QUEUE, q.filter((n) => !numbers.includes(n)));
}

/** When the train leaves, in words, and whether it can leave now. */
export async function departure(): Promise<{ ready: boolean; when: string }> {
  const bot = (await botInfo()).value;
  if (bot?.running === false) return { ready: false, when: `when the bot runs again (it is ${bot.status})` };
  const t = await timerState();
  if (!t.value) return { ready: false, when: "when the survival timer answers again" };
  if (t.value.state === "running") return { ready: false, when: `when episode ${t.value.episodeId} ends` };
  return { ready: true, when: "now, between episodes" };
}

export async function trainStatus() {
  const [q, last, d] = await Promise.all([queued(), db.getJSON<Departure>(LAST), departure().catch(() => ({ ready: false, when: "soon" }))]);
  return { queued: q, departs: d.when, last };
}

interface PullHead {
  number: number;
  title: string;
  state: string;
  merged: boolean;
  body: string | null;
  head: { sha: string };
}

let leaving: Promise<Departure | null> | null = null;

/** Ship every queued pull request now, as one push. A second call while it runs gets the same departure. */
export function depart(trigger: Departure["trigger"], afterEpisode?: number): Promise<Departure | null> {
  leaving ??= leave(trigger, afterEpisode).finally(() => (leaving = null));
  return leaving;
}

async function leave(trigger: Departure["trigger"], afterEpisode?: number): Promise<Departure | null> {
  const q = await queued();
  if (!q.length) return null;
  const run: Departure = { at: new Date().toISOString(), trigger, afterEpisode, shipped: [], conflicts: [] };

  // Drop what left the queue another way (merged or closed by hand), and what changed since its vote: a vote
  // approves one commit, so new commits mean a new vote.
  const pulls: PullHead[] = [];
  for (const n of q) {
    const p = await gh<PullHead>("GET", `/repos/${REPO}/pulls/${n}`).catch(() => null);
    if (!p || p.state !== "open") {
      await dequeue([n]);
      continue;
    }
    const newer = (await board(true)).value?.superseded.find((x) => x.number === n);
    if (newer) {
      await dequeue([n]);
      const d = await db.decision(prKey(n));
      if (d) await db.putDecision(prKey(n), { ...d, status: "failed", error: `Superseded by #${newer.by}, which fixes the same finding.` });
      await comment(n, `**Off the train**: #${newer.by} fixes the same finding and is newer, so only it can ship. Vote on #${newer.by} in ${factory}.`).catch(() => {});
      continue;
    }
    const voted = (await db.decision(prKey(n)))?.sha;
    if (voted && voted !== p.head.sha) {
      await dequeue([n]);
      await db.del(`decision:${prKey(n)}`);
      await db.del(`votes:${prKey(n)}`);
      await comment(n, `**Off the train**: new commits arrived after the vote passed (it approved \`${voted.slice(0, 7)}\`, the branch is now at \`${p.head.sha.slice(0, 7)}\`). The votes were reset: vote again in ${factory}.`).catch(() => {});
      console.log(`[train] #${n} changed after its vote; votes reset`);
      continue;
    }
    pulls.push(p);
  }
  if (!pulls.length) {
    await board(true);
    return null;
  }

  const base = (await gh<{ object: { sha: string } }>("GET", `/repos/${REPO}/git/ref/heads/${BRANCH}`)).object.sha;
  const staging = `factory/release-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  await gh("POST", `/repos/${REPO}/git/refs`, { ref: `refs/heads/${staging}`, sha: base });
  try {
    for (const p of pulls) {
      try {
        await gh("POST", `/repos/${REPO}/merges`, { base: staging, head: p.head.sha, commit_message: `Merge #${p.number}: ${p.title}\n\nShipped by the Survival Factory.` });
        run.shipped.push(p.number);
      } catch (err) {
        if (err instanceof GitHubError && err.status === 409) run.conflicts.push(p.number);
        else throw err;
      }
    }
    if (run.shipped.length) {
      const head = (await gh<{ object: { sha: string } }>("GET", `/repos/${REPO}/git/ref/heads/${staging}`)).object.sha;
      try {
        // One push to the default branch: one build, one redeploy. Never forced: if the branch moved, wait.
        await gh("PATCH", `/repos/${REPO}/git/refs/heads/${BRANCH}`, { sha: head, force: false });
        run.sha = head;
      } catch (err) {
        if (err instanceof GitHubError && err.status === 422) {
          run.error = `${BRANCH} moved while the train was leaving; it leaves again on the next check`;
          run.shipped = [];
          run.conflicts = [];
          console.log(`[train] ${run.error}`);
          return run;
        }
        throw err;
      }
    }
  } catch (err) {
    run.error = err instanceof Error ? err.message : String(err);
    console.error(`[train] departure failed: ${run.error}`);
    return run;
  } finally {
    await gh("DELETE", `/repos/${REPO}/git/refs/heads/${staging}`).catch(() => {});
  }

  const together = (n: number) => {
    const others = run.shipped.filter((x) => x !== n).map((x) => `#${x}`);
    return others.length ? ` together with ${others.join(", ")}` : "";
  };
  const when = trigger === "admin" ? "when an admin shipped it" : afterEpisode ? `after episode ${afterEpisode} ended` : "between episodes";
  for (const p of pulls) {
    const k = prKey(p.number);
    const d = await db.decision(k);
    if (run.shipped.includes(p.number)) {
      await comment(p.number, `**Shipped** by ${factory}${together(p.number)}, ${when}, in \`${run.sha!.slice(0, 7)}\`. The bot redeploys on the new build and starts a fresh episode.`).catch(() => {});
      if (d) await db.putDecision(k, { ...d, status: "done", error: undefined });
      // GitHub marks a pull request merged when its commits reach the base branch by a push. If it didn't,
      // close it, so it doesn't sit open with its code already shipped.
      const after = await gh<{ state: string; merged: boolean }>("GET", `/repos/${REPO}/pulls/${p.number}`).catch(() => null);
      if (after && after.state === "open" && !after.merged) await gh("PATCH", `/repos/${REPO}/pulls/${p.number}`, { state: "closed" }).catch(() => {});
      // GitHub closes the issues a pull request fixes when it is merged; make sure, since this merge is a push.
      for (const issue of fixesOf(p.body)) {
        const i = await gh<{ state: string }>("GET", `/repos/${REPO}/issues/${issue}`).catch(() => null);
        if (i?.state === "open") {
          await comment(issue, `Fixed by #${p.number}, shipped by ${factory}.`).catch(() => {});
          await gh("PATCH", `/repos/${REPO}/issues/${issue}`, { state: "closed", state_reason: "completed" }).catch(() => {});
        }
      }
    } else if (run.conflicts.includes(p.number)) {
      const error = `It conflicts with ${BRANCH}${run.shipped.length ? ` or with ${run.shipped.map((x) => `#${x}`).join(", ")}, which shipped first` : ""}.`;
      await comment(p.number, `**Not shipped**: ${error} Update the branch, then an admin can retry it in ${factory}.`).catch(() => {});
      if (d) await db.putDecision(k, { ...d, status: "failed", error });
    }
  }
  await dequeue([...run.shipped, ...run.conflicts]);
  await db.setJSON(LAST, run);
  await board(true);
  record({
    name: run.shipped.length ? `Release: shipped ${run.shipped.map((n) => `#${n}`).join(", ")}` : "Release: nothing shipped",
    session: "release",
    attributes: { "factory.trigger": trigger, "factory.sha": run.sha },
    output: run,
  });
  console.log(`[train] shipped ${run.shipped.map((n) => `#${n}`).join(", ") || "nothing"}${run.conflicts.length ? `; conflicts: ${run.conflicts.map((n) => `#${n}`).join(", ")}` : ""} (${trigger}${run.sha ? `, ${run.sha.slice(0, 7)}` : ""})`);
  return run;
}

const fixesOf = (body: string | null) =>
  [...(body ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/gi)].map((m) => Number(m[1]));

/** One check: leave if there is a queue and the timer is between episodes. Every 10 seconds in production. */
export async function trainTick(): Promise<Departure | null> {
  if (!(await queued()).length) return null;
  const d = await departure();
  if (!d.ready) return null;
  const last = (await timerResults()).value?.recent[0]?.episode;
  return depart("episode-end", last);
}

export function startTrain(): void {
  setInterval(() => void trainTick().catch((e) => console.error(`[train] ${e instanceof Error ? e.message : e}`)), 10_000);
}

export type { Decision };
