// The production line: findings get "Build it" votes, pull requests get "Ship it" votes. A finding that
// passes gets the `approved` label (the room's GitHub observer hands it to the coding agent); a pull request that passes is
// merged. Admins can pass or reject anything.
import { addLabel, board, closeIssue, closePull, comment, LABELS, type Board, type Item } from "./github";
import type { Viewer } from "./identity";
import { ACTIVE_DAYS, activePeople, db, passes, threshold, type Decision, type Vote } from "./store";
import { departure, enqueue, trainStatus } from "./train";

export type Kind = Item["kind"];
const key = (kind: Kind, number: number) => `${kind}:${number}`;
const FACTORY_URL = process.env.FACTORY_URL?.replace(/\/+$/, "");
const factory = FACTORY_URL ? `the [Survival Factory](${FACTORY_URL})` : "the Survival Factory";

export class LineError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface Tally {
  yes: number;
  no: number;
  threshold: number;
  mine: Vote | null;
  decision: Decision | null;
}

async function tallyOf(kind: Kind, number: number, viewer: Viewer | null, needed: number): Promise<Tally> {
  const [votes, decision] = await Promise.all([db.votes(key(kind, number)), db.decision(key(kind, number))]);
  const all = Object.values(votes);
  return {
    yes: all.filter((v) => v === "yes").length,
    no: all.filter((v) => v === "no").length,
    threshold: needed,
    mine: viewer ? (votes[viewer.id] ?? null) : null,
    decision,
  };
}

async function quorum() {
  const active = (await activePeople()).length;
  return { active, needed: threshold(active) };
}

/** Everything the production line shows, with the viewer's own votes. */
export async function line(viewer: Viewer | null) {
  const [b, q] = await Promise.all([board(), quorum()]);
  const withTally = (items: Item[] = []) =>
    Promise.all(items.map(async (i) => ({ ...i, tally: await tallyOf(i.kind, i.number, viewer, q.needed) })));
  const v = b.value;
  return {
    findings: await withTally(v?.findings),
    approved: await withTally(v?.approved),
    pulls: await withTally(v?.pulls),
    drafts: v?.drafts ?? [],
    outside: v?.outside ?? 0,
    superseded: v?.superseded ?? [],
    merged: v?.merged ?? [],
    people: { active: q.active, activeDays: ACTIVE_DAYS, threshold: q.needed },
    train: await trainStatus().catch(() => null),
    at: b.at,
    error: b.error,
  };
}

/** The open finding or pull request, refetching once if the cached board does not have it yet. */
async function openItem(kind: Kind, number: number): Promise<Item> {
  const find = (b?: Board) => (kind === "finding" ? b?.findings : b?.pulls)?.find((i) => i.number === number);
  let item = find((await board()).value);
  if (!item) item = find((await board(true)).value);
  if (!item) throw new LineError(kind === "finding" ? `#${number} is not an open finding waiting for a vote` : `#${number} is not an open pull request ready for a vote`, 404);
  return item;
}

export async function vote(viewer: Viewer, kind: Kind, number: number, choice: Vote | null): Promise<Tally> {
  const item = await openItem(kind, number);
  const existing = await db.decision(key(kind, number));
  if (existing && existing.status !== "failed") throw new LineError("This one is already decided", 409);
  await db.setVote(key(kind, number), viewer.id, choice);
  await evaluate(item);
  const q = await quorum();
  return tallyOf(kind, number, viewer, q.needed);
}

/** Pass the item if its votes reach the threshold now. */
async function evaluate(item: Item): Promise<void> {
  const q = await quorum();
  const t = await tallyOf(item.kind, item.number, null, q.needed);
  if (t.decision || !passes(t.yes, t.no, q.needed)) return;
  await decide(item, { outcome: "passed", by: "vote", yes: t.yes, no: t.no, threshold: q.needed, active: q.active });
}

/** An admin passes or rejects an item, whatever its votes. */
export async function overrule(admin: Viewer, kind: Kind, number: number, outcome: Decision["outcome"]): Promise<Decision> {
  if (!admin.admin) throw new LineError("Only admins can overrule a vote", 403);
  const item = await openItem(kind, number);
  const q = await quorum();
  const t = await tallyOf(kind, number, null, q.needed);
  return decide(item, { outcome, by: "admin", actor: admin.name ?? admin.email, yes: t.yes, no: t.no, threshold: q.needed, active: q.active }, true);
}

async function decide(item: Item, d: Omit<Decision, "at" | "status">, retry = false): Promise<Decision> {
  const k = key(item.kind, item.number);
  const decision: Decision = { ...d, ...(item.kind === "pr" && item.headSha ? { sha: item.headSha } : {}), at: new Date().toISOString(), status: "acting" };
  if (!(await db.claim(k, decision))) {
    const existing = await db.decision(k);
    // Another vote decided it a moment ago: this vote still counted.
    if (!retry && existing) return existing;
    // Only a decision whose GitHub step failed can be decided again, by an admin.
    if (!retry || existing?.status !== "failed") throw new LineError("This one is already decided", 409);
    await db.putDecision(k, decision);
  }
  try {
    decision.status = await act(item, decision);
  } catch (err) {
    decision.status = "failed";
    decision.error = err instanceof Error ? err.message : String(err);
    console.error(`[line] ${item.kind} #${item.number} ${decision.outcome}: ${decision.error}`);
  }
  await db.putDecision(k, decision);
  await board(true); // the item has moved on GitHub
  return decision;
}

function why(d: Decision): string {
  if (d.by === "admin") return "by an admin";
  return `by ${d.yes} yes to ${d.no} no. It needed ${d.threshold} yes: half of the ${d.active} ${d.active === 1 ? "person" : "people"} active in the last ${ACTIVE_DAYS} days`;
}

async function act(item: Item, d: Decision): Promise<Decision["status"]> {
  if (item.kind === "finding" && d.outcome === "passed") {
    await addLabel(item.number, LABELS.approved.name);
    await comment(item.number, `**Build it**: approved in ${factory} ${why(d)}.\n\nThe \`${LABELS.approved.name}\` label hands it to the coding agent, which writes the fix.`);
  } else if (item.kind === "finding") {
    await addLabel(item.number, LABELS.rejected.name);
    await comment(item.number, `**Not now**: rejected in ${factory} ${why(d)}.`);
    await closeIssue(item.number, "not_planned");
  } else if (d.outcome === "passed") {
    // On the release train: it ships with the others when the running episode ends (src/train.ts).
    await enqueue(item.number);
    const { when } = await departure().catch(() => ({ when: "when the running episode ends" }));
    await comment(item.number, `**Ship it**: passed in ${factory} ${why(d)}.\n\nIt merges ${when}, together with any other pull request that passes before then, so the bot gets one new build and no survival run is cut short.`);
    return "queued";
  } else {
    await comment(item.number, `**Not shipped**: closed in ${factory} ${why(d)}.`);
    await closePull(item.number);
  }
  return "done";
}

/** Re-check every open item: the threshold moves as people come and go. */
export async function sweep(): Promise<void> {
  const b = (await board(true)).value;
  if (!b) return;
  for (const item of [...b.findings, ...b.pulls]) {
    try {
      await evaluate(item);
    } catch (err) {
      console.error(`[line] sweep ${item.kind} #${item.number}: ${err instanceof Error ? err.message : err}`);
    }
  }
}
