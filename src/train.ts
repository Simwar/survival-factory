// The release train. A pull request that passes "Ship it" is queued, not merged. When the running episode
// ends, every queued pull request ships together as one push to the default branch, so the bot gets one
// new build and one redeploy, and no survival run is cut short. While the bot is paused it waits: a paused
// deployment can't be redeployed. Admins can ship at once.
//
// The default branch takes changes only through pull requests, with a code owner's review (its ruleset). So
// the train merges the queue into a staging branch, opens one release pull request from it, and merges that.
// The release pull request has no review of its own: the factory's token belongs to a repository admin, who
// may bypass the review rules through a pull request, never by a direct push. The coding agent's app can't.
import { botInfo, timerResults, timerState } from "./bot";
import { board, comment, gh, GitHubError, RELEASE_PREFIX, REPO } from "./github";
import { record } from "./audit";
import { db, type Decision } from "./store";

const QUEUE = "train:queue"; // pull request numbers, in the order they passed
const LAST = "train:last";
const HOLD = "train:hold"; // after GitHub refused a departure: not before this time (ISO)
const REFUSALS = "train:refusals"; // departures GitHub refused in a row: each doubles the wait before the next
const FACTORY_URL = process.env.FACTORY_URL?.replace(/\/+$/, "");
const factory = FACTORY_URL ? `the [Survival Factory](${FACTORY_URL})` : "the Survival Factory";
const BRANCH = process.env.BOT_BRANCH || "main";
// Read when used, so tests can shorten them.
const retryMinutes = () => Number(process.env.TRAIN_RETRY_MIN || 15);
const MAX_RETRY_MIN = 6 * 60;
const githubWaitMs = () => Number(process.env.TRAIN_GITHUB_WAIT_MS ?? 2_000);

export interface Departure {
  at: string;
  trigger: "episode-end" | "admin";
  /** The episode that had just ended, when the train left at an episode's end. */
  afterEpisode?: number;
  sha?: string;
  /** The release pull request that carried the queue into the default branch. */
  release?: number;
  shipped: number[];
  conflicts: number[];
  error?: string;
  /** After an error: when the train tries again on its own. */
  retryAt?: string;
}

const prKey = (n: number) => `pr:${n}`;

export async function queued(): Promise<number[]> {
  return (await db.getJSON<number[]>(QUEUE)) ?? [];
}

// The queue is read and written whole, so changes to it go one at a time: a vote that passes while the train
// leaves must not be lost.
let queueTurn: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(change: () => Promise<T>): Promise<T> {
  const next = queueTurn.then(change, change);
  queueTurn = next.catch(() => {});
  return next;
}

/** Put a pull request that passed on the train. */
export function enqueue(number: number): Promise<void> {
  return oneAtATime(async () => {
    const q = await queued();
    if (!q.includes(number)) await db.setJSON(QUEUE, [...q, number]);
  });
}

function dequeue(numbers: number[]): Promise<void> {
  return oneAtATime(async () => {
    const q = await queued();
    await db.setJSON(QUEUE, q.filter((n) => !numbers.includes(n)));
  });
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
  const [q, last, d, hold] = await Promise.all([queued(), db.getJSON<Departure>(LAST), departure().catch(() => ({ ready: false, when: "soon" })), db.getJSON<string>(HOLD)]);
  const held = hold && Date.parse(hold) > Date.now() ? hold : null;
  // After a refusal it doesn't leave before the hold ends, whatever the episode does.
  const departs = held ? `after ${held.slice(11, 16)} UTC, when it tries again: GitHub refused the last try` : d.when;
  return { queued: q, departs, last };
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
      if (p) await leftByHand(p);
      else await dequeue([n]);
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
    // A decision without the commit it approved ships nothing: it fails closed.
    const voted = (await db.decision(prKey(n)))?.sha;
    if (voted !== p.head.sha) {
      await dequeue([n]);
      await db.del(`decision:${prKey(n)}`);
      await db.del(`votes:${prKey(n)}`);
      const approved = voted ? `it approved \`${voted.slice(0, 7)}\`` : "it recorded no commit";
      await comment(n, `**Off the train**: new commits arrived after the vote passed (${approved}, the branch is now at \`${p.head.sha.slice(0, 7)}\`). The votes were reset: vote again in ${factory}.`).catch(() => {});
      console.log(`[train] #${n} changed after its vote; votes reset`);
      continue;
    }
    pulls.push(p);
  }
  if (!pulls.length) {
    await board(true);
    return null;
  }

  const when = trigger === "admin" ? "when an admin shipped it" : afterEpisode ? `after episode ${afterEpisode} ended` : "between episodes";
  const base = (await gh<{ object: { sha: string } }>("GET", `/repos/${REPO}/git/ref/heads/${BRANCH}`)).object.sha;
  const staging = `${RELEASE_PREFIX}${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  await gh("POST", `/repos/${REPO}/git/refs`, { ref: `refs/heads/${staging}`, sha: base });
  // Only the train writes to its staging branch. Each merge must sit on the one before it and bring exactly the
  // voted commit, and the release merges exactly the last of them: a commit pushed to the staging branch by
  // anyone else in between stops the departure instead of shipping unvoted.
  let expected = base;
  try {
    for (const p of pulls) {
      try {
        const merge = await gh<{ sha: string; parents?: { sha: string }[] } | undefined>("POST", `/repos/${REPO}/merges`, { base: staging, head: p.head.sha, commit_message: `Merge #${p.number}: ${p.title}\n\nShipped by the Survival Factory.` });
        if (merge) {
          const [first, second] = (merge.parents ?? []).map((x) => x.sha);
          if (first !== expected || second !== p.head.sha) throw new Error(`the staging branch changed under the train while it merged #${p.number}`);
          expected = merge.sha;
        }
        run.shipped.push(p.number);
      } catch (err) {
        if (err instanceof GitHubError && err.status === 409) run.conflicts.push(p.number);
        else throw err;
      }
    }
    if (run.shipped.length) {
      const head = (await gh<{ object: { sha: string } }>("GET", `/repos/${REPO}/git/ref/heads/${staging}`)).object.sha;
      if (head !== expected) throw new Error(`the staging branch changed under the train: it is at ${head.slice(0, 7)}, not ${expected.slice(0, 7)}`);
      const release = await shipRelease(staging, expected, run.shipped, when);
      run.release = release.number;
      run.sha = release.sha;
    }
  } catch (err) {
    // Nothing shipped: the queue stays, and the train waits before it tries again, so a refusal that lasts
    // (a ruleset, a permission) doesn't open and close a release pull request every few seconds.
    run.error = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ");
    run.shipped = [];
    run.conflicts = [];
    run.release = undefined;
    // Each refusal in a row doubles the wait, up to 6 hours: a refusal that lasts opens a few release pull
    // requests a day, not one every 15 minutes.
    const refusals = ((await db.getJSON<number>(REFUSALS)) ?? 0) + 1;
    await db.setJSON(REFUSALS, refusals);
    const waitMin = Math.min(retryMinutes() * 2 ** (refusals - 1), MAX_RETRY_MIN);
    run.retryAt = new Date(Date.now() + waitMin * 60_000).toISOString();
    await db.setJSON(HOLD, run.retryAt);
    await db.setJSON(LAST, run);
    record({ name: "Release: GitHub refused", session: "release", attributes: { "factory.trigger": trigger }, output: run, error: run.error });
    console.error(`[train] departure failed, trying again at ${run.retryAt}: ${run.error}`);
    return run;
  } finally {
    await gh("DELETE", `/repos/${REPO}/git/refs/heads/${staging}`).catch(() => {});
  }
  await db.del(HOLD);
  await db.del(REFUSALS);

  const together = (n: number) => {
    const others = run.shipped.filter((x) => x !== n).map((x) => `#${x}`);
    return others.length ? ` together with ${others.join(", ")}` : "";
  };
  for (const p of pulls) {
    const k = prKey(p.number);
    const d = await db.decision(k);
    if (run.shipped.includes(p.number)) {
      await comment(p.number, `**Shipped** by ${factory}${together(p.number)}, ${when}, in #${run.release} (\`${run.sha!.slice(0, 7)}\`). The bot redeploys on the new build and starts a fresh episode.`).catch(() => {});
      if (d) await db.putDecision(k, { ...d, status: "done", error: undefined });
      // GitHub marks a pull request merged once its commits reach the base branch, a few seconds after the
      // release merges. If it doesn't, close it, so it doesn't sit open with its code already shipped.
      if (!(await markedMerged(p.number))) await gh("PATCH", `/repos/${REPO}/pulls/${p.number}`, { state: "closed" }).catch(() => {});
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

/**
 * Carry the staging branch into the default branch: one release pull request, merged with a merge commit, so
 * one push, one build, one redeploy. The shipped pull requests' commits reach the branch unchanged, so GitHub
 * marks them merged. If the merge fails, the release pull request is closed.
 */
async function shipRelease(staging: string, head: string, numbers: number[], when: string): Promise<{ number: number; sha: string }> {
  const list = numbers.map((n) => `#${n}`).join(", ");
  const release = await gh<{ number: number }>("POST", `/repos/${REPO}/pulls`, {
    title: `Release: ${list}`,
    head: staging,
    base: BRANCH,
    body: `Shipped by ${factory} ${when}: ${list}. Each passed a "Ship it" vote at the commit merged here.`,
  });
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const merged = await gh<{ sha: string }>("PUT", `/repos/${REPO}/pulls/${release.number}/merge`, {
          merge_method: "merge",
          sha: head, // exactly what was staged
          commit_title: `Release: ${list}`,
          commit_message: `Shipped by the Survival Factory ${when}.`,
        });
        return { number: release.number, sha: merged.sha };
      } catch (err) {
        // A new pull request's mergeability takes GitHub a moment to work out.
        if (attempt < 4 && err instanceof GitHubError && err.status === 405 && /not mergeable/i.test(err.message)) {
          await Bun.sleep(githubWaitMs());
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    await gh("PATCH", `/repos/${REPO}/pulls/${release.number}`, { state: "closed" }).catch(() => {});
    throw err;
  }
}

/** Whether GitHub has marked a shipped pull request merged, waiting a few seconds for it to notice. */
async function markedMerged(number: number): Promise<boolean> {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const p = await gh<{ state: string; merged: boolean }>("GET", `/repos/${REPO}/pulls/${number}`).catch(() => null);
    if (!p || p.merged || p.state !== "open") return true;
    if (attempt < 5) await Bun.sleep(githubWaitMs());
  }
  return false;
}

/** A queued pull request merged or closed on GitHub: off the train, and its card says what happened. */
async function leftByHand(p: PullHead): Promise<void> {
  await dequeue([p.number]);
  const d = await db.decision(prKey(p.number));
  if (!d || d.status !== "queued") return;
  await db.putDecision(prKey(p.number), p.merged ? { ...d, status: "done", error: undefined } : { ...d, status: "failed", error: "It was closed on GitHub before the train left." });
  console.log(`[train] #${p.number} was ${p.merged ? "merged" : "closed"} on GitHub: off the train`);
}

/**
 * Drop what was merged or closed on GitHub since it passed, so the train stops listing it at once instead of
 * when it next leaves. The board (refreshed every minute) says what is still open; GitHub confirms the rest.
 */
async function dropLeftByHand(): Promise<void> {
  const b = (await board()).value;
  if (!b) return;
  const open = new Set([...b.pulls, ...b.drafts].map((p) => p.number));
  for (const n of await queued()) {
    if (open.has(n)) continue;
    const p = await gh<PullHead>("GET", `/repos/${REPO}/pulls/${n}`).catch(() => null);
    if (p && p.state !== "open") await leftByHand(p);
  }
}

/** One check: leave if there is a queue and the timer is between episodes. Every 10 seconds in production. */
export async function trainTick(): Promise<Departure | null> {
  if (!(await queued()).length) return null;
  await dropLeftByHand();
  if (!(await queued()).length) return null;
  const hold = await db.getJSON<string>(HOLD);
  if (hold && Date.parse(hold) > Date.now()) return null; // GitHub refused the last try; an admin can still ship now
  const d = await departure();
  if (!d.ready) return null;
  const last = (await timerResults()).value?.recent[0]?.episode;
  return depart("episode-end", last);
}

export function startTrain(): void {
  setInterval(() => void trainTick().catch((e) => console.error(`[train] ${e instanceof Error ? e.message : e}`)), 10_000);
}

export type { Decision };
