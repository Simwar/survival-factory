// The sentinel, inside the factory: every SENTINEL_INTERVAL_MIN minutes it runs the sentinel's `improvement`
// check on the bot's new traces, and files each new issue it finds as a GitHub issue labeled `finding`, for
// people to vote on. It keeps the check's issue ledger in Redis between runs.
import { accessToken, API_URL, deployment } from "../astro";
import { BOT_ID } from "../bot";
import { board, comment, createIssue, issuesByMe, LABELS } from "../github";
import { resetPending } from "../since";
import { STATE } from "./state";
import { db } from "../store";
import { improvementCheck, STATE_FORMAT, type ImprovementState } from "./vendor/checks/improvement/index.ts";
import { AstropodsClient } from "./vendor/shared/astropods.ts";
import type { Check, SentinelFinding } from "./vendor/shared/check.ts";
import { chatJSON, llmConfigFromEnv } from "./vendor/shared/llm.ts";
import { tracerFromEnv } from "./vendor/shared/telemetry.ts";

export const INTERVAL_MIN = Number(process.env.SENTINEL_INTERVAL_MIN || 60);
const LOOKBACK_HOURS = Number(process.env.SENTINEL_LOOKBACK_HOURS || 6);
const MAX_NEW_ISSUES = Number(process.env.SENTINEL_MAX_NEW_ISSUES || 3);
// No new findings while this many wait for a vote: voters see a short list, and what keeps happening is filed
// once votes make room.
const MAX_OPEN_FINDINGS = Number(process.env.SENTINEL_MAX_OPEN_FINDINGS || 10);
const FACTORY_URL = process.env.FACTORY_URL?.replace(/\/+$/, "");

const RUNS = "sentinel:runs";
const FILED = "sentinel:filed"; // fingerprint -> issue number

const llm = llmConfigFromEnv({
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  LLM_MODEL: process.env.SENTINEL_MODEL || "claude-opus-5-5",
  MODEL_VIA: process.env.MODEL_VIA,
  ASTRO_GATEWAY_URL: process.env.ASTRO_GATEWAY_URL,
  ASTRO_GATEWAY_API_KEY: process.env.ASTRO_GATEWAY_API_KEY,
  MODEL_DEFAULT: process.env.MODEL_DEFAULT,
});
// The sentinel's own spans go to the factory's traces in Astropods, when the platform injects an endpoint.
const tracer = tracerFromEnv(process.env, { "astro.component": "sentinel" });

export const sentinelEnabled = () => !!(BOT_ID && process.env.GITHUB_TOKEN && process.env.ASTRO_CLIENT_SECRET);

export interface SentinelRun {
  at: string;
  trigger: "schedule" | "admin";
  status: "done" | "skipped" | "failed";
  summary: string;
  traces: number;
  findings: number;
  filed: { number: number; title: string; url: string }[];
  notes: string[];
  model?: string;
  usage?: { calls: number; promptTokens: number; completionTokens: number };
  durationMs: number;
  error?: string;
}

const MARKER = /<!-- sentinel-fingerprint: (.+?) -->/;

/**
 * Fingerprints already filed: the ones saved in Redis, plus the markers in the issues the factory opened on
 * GitHub, so a finding is filed once even if Redis loses it or a run stopped before saving it.
 */
async function filedFingerprints(): Promise<Record<string, number>> {
  const issues = await issuesByMe();
  // Closed as not planned without the rejected label: a cleanup, not a decision. It can be filed again if it
  // keeps happening. A finding rejected by a vote, or fixed, is never filed again.
  const cleaned = new Set(
    issues.filter((i) => i.state === "closed" && i.stateReason === "not_planned" && !i.labels.includes(LABELS.rejected.name)).map((i) => i.number),
  );
  const saved = (await db.getJSON<Record<string, number>>(FILED)) ?? {};
  const filed = Object.fromEntries(Object.entries(saved).filter(([, n]) => !cleaned.has(n)));
  for (const issue of issues) {
    if (cleaned.has(issue.number)) continue;
    const m = issue.body.match(MARKER);
    if (m?.[1]) filed[m[1]] ??= issue.number;
  }
  await db.setJSON(FILED, filed);
  return filed;
}

function issueBody(f: SentinelFinding, window: { start?: string; end: string }, note?: string): string {
  const traces = (f.traces ?? []).slice(0, 10);
  const more = (f.traces?.length ?? 0) > traces.length ? ", …" : "";
  const where = FACTORY_URL ? `the [Survival Factory](${FACTORY_URL})` : "the Survival Factory";
  return [
    note ?? "",
    f.why,
    `**Severity:** ${f.severity === "fail" ? "high" : "medium"}`,
    traces.length ? `**Traces** (in the bot's Astropods deployment \`${BOT_ID}\`): ${traces.map((t) => `\`${t}\``).join(", ")}${more}` : "",
    f.prompt ? `<details><summary>Fix prompt for a coding agent</summary>\n\n${f.prompt}\n\n</details>` : "",
    "---",
    `Filed by the sentinel in ${where} from the bot's traces${window.start ? ` between ${window.start} and ${window.end}` : ""}. Vote **Build it** there to send it to the coding agent.`,
    `<!-- sentinel-fingerprint: ${f.fingerprint} -->`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

let running: Promise<SentinelRun> | null = null;

/** One run. A second call while one runs gets the same run. `check` is replaced only in tests. */
export function runSentinel(trigger: SentinelRun["trigger"], check: Check<ImprovementState> = improvementCheck): Promise<SentinelRun> {
  running ??= run(trigger, check).finally(() => (running = null));
  return running;
}

export const sentinelRunning = () => running !== null;

async function run(trigger: SentinelRun["trigger"], check: Check<ImprovementState>): Promise<SentinelRun> {
  const startedAt = Date.now();
  const record: SentinelRun = { at: new Date().toISOString(), trigger, status: "failed", summary: "", traces: 0, findings: 0, filed: [], notes: [], model: llm?.model, durationMs: 0 };
  // While the list is full a scheduled run can't file anything, and each one costs about $0.50 of model calls:
  // wait until votes make room. An admin's run still goes.
  if (trigger === "schedule" && resetPending()) {
    record.status = "skipped";
    record.summary = "A fresh start is under way: the sentinel waits until the bot has been paused with no results.";
    return save(record, startedAt);
  }
  if (trigger === "schedule") {
    const waiting = await board(true).then((b) => b.value?.findings.length ?? 0).catch(() => 0);
    if (waiting >= MAX_OPEN_FINDINGS) {
      record.status = "skipped";
      record.summary = `${waiting} findings are waiting for a vote (the limit is ${MAX_OPEN_FINDINGS}), so the sentinel waits until votes make room.`;
      return save(record, startedAt);
    }
  }
  const root = tracer.startTrace("sentinel improvement", { "astro.agent.name": "survival-factory", "session.id": `sentinel-${BOT_ID}` });
  try {
    if (!sentinelEnabled()) throw new Error("The sentinel needs BOT_DEPLOYMENT_ID, GITHUB_TOKEN and the machine app's secret");
    const state = check.stateOf(await db.getJSON(STATE));
    const dep = await deployment(BOT_ID);
    // A fresh token: a run can take minutes, and the client never refreshes it.
    const client = new AstropodsClient(API_URL, await accessToken(true));
    const end = new Date().toISOString();
    const outcome = await check.run(
      {
        env: { LOOKBACK_DAYS: String(LOOKBACK_HOURS / 24), MAX_TRACES_PER_ANALYSIS: process.env.SENTINEL_MAX_TRACES || "150" },
        client,
        deploymentId: BOT_ID,
        deploymentName: dep.display_name || dep.name || BOT_ID,
        deployment: { id: dep.id ?? BOT_ID, build_id: dep.build_id, name: dep.name, display_name: dep.display_name },
        llm,
        end,
        root,
      },
      state,
    );
    await db.setJSON(STATE, check.trimState(outcome.state, 512 * 1024));
    Object.assign(record, { status: outcome.status, summary: outcome.summary, traces: outcome.traces, findings: outcome.findings.length, notes: outcome.notes, usage: outcome.usage });

    const filed = await filedFingerprints();
    const waiting = (await board(true)).value?.findings.length ?? 0;
    const room = Math.max(0, Math.min(MAX_NEW_ISSUES, MAX_OPEN_FINDINGS - waiting));
    const fresh = outcome.findings.filter((f) => f.fingerprint && f.severity !== "info" && !filed[f.fingerprint]).length;
    if (fresh > room) {
      record.notes.unshift(`${waiting} findings are waiting for a vote and the limit is ${MAX_OPEN_FINDINGS}, so ${room ? `only ${room} of ${fresh}` : `none of the ${fresh}`} new ones ${room === 1 ? "was" : "were"} filed. The rest are filed if they keep happening once votes make room.`);
    }
    const window = { start: state?.lastPulledAt, end };
    for (const f of outcome.findings) {
      if (!f.fingerprint) continue;
      const existing = filed[f.fingerprint];
      if (f.severity === "info") {
        // The ledger resolved it: say so once on its issue, which stays open for people to close.
        if (existing && !(await db.getJSON(`sentinel:resolved:${f.fingerprint}`))) {
          await comment(existing, `The sentinel has not seen this in its last two runs (${end}). It may be fixed.`);
          await db.setJSON(`sentinel:resolved:${f.fingerprint}`, end);
        }
        continue;
      }
      if (existing || record.filed.length >= room) continue;
      const issue = await createIssue(f.title, issueBody(f, window), [LABELS.finding.name]);
      filed[f.fingerprint] = issue.number;
      await db.setJSON(FILED, filed);
      record.filed.push({ number: issue.number, title: f.title, url: issue.url });
      console.log(`[sentinel] filed #${issue.number}: ${f.title}`);
      if (issue.labelError) {
        // Without the label the board does not show it. Say so, and keep going.
        const note = `#${issue.number} has no ${LABELS.finding.name} label, so the board does not show it: ${issue.labelError}`;
        record.notes.unshift(note);
        console.error(`[sentinel] ${note}`);
      }
    }
    if (record.filed.length) await board(true);
  } catch (err) {
    record.status = "failed";
    record.error = err instanceof Error ? err.message : String(err);
    root.error(err);
    console.error(`[sentinel] run failed: ${record.error}`);
  } finally {
    root.output({ status: record.status, summary: record.summary, filed: record.filed.length }).end();
    void tracer.flush();
  }
  return save(record, startedAt);
}

/** Keep the run in the last 20, and log it. */
async function save(record: SentinelRun, startedAt: number): Promise<SentinelRun> {
  record.durationMs = Date.now() - startedAt;
  const runs = (await db.getJSON<SentinelRun[]>(RUNS)) ?? [];
  await db.setJSON(RUNS, [record, ...runs].slice(0, 20));
  const u = record.usage;
  console.log(`[sentinel] ${record.status} in ${Math.round(record.durationMs / 1000)}s: ${record.summary || record.error} (${record.traces} traces, ${record.findings} findings, ${record.filed.length} filed${u ? `, ${u.calls} model calls, ${u.promptTokens}+${u.completionTokens} tokens` : ""})`);
  return record;
}

export async function sentinelStatus() {
  const runs = (await db.getJSON<SentinelRun[]>(RUNS)) ?? [];
  return { enabled: sentinelEnabled(), model: llm?.model ?? null, intervalMin: INTERVAL_MIN, running: sentinelRunning(), nextAt, runs: runs.slice(0, 5) };
}

let nextAt: string | null = null;

/** Run every INTERVAL_MIN minutes, the first a minute after boot. */
/** At boot, one tiny call through the same path the runs use, so the logs say whether the model answers. */
async function checkModel(): Promise<void> {
  if (!llm) return;
  const via = llm.baseUrl ? llm.baseUrl.replace(/^https?:\/\//, "") : "Anthropic";
  try {
    const usage = { calls: 0, promptTokens: 0, completionTokens: 0 };
    await chatJSON<unknown>(llm, "Reply with JSON only.", 'Reply with {"ok": true}.', usage, 50);
    console.log(`[sentinel] model check: ${llm.model} via ${via} answered`);
  } catch (err) {
    console.error(`[sentinel] model check: ${llm.model} via ${via} failed: ${err instanceof Error ? err.message : err}`);
  }
}

export function scheduleSentinel(): void {
  if (!sentinelEnabled()) {
    console.log("[sentinel] off: it needs BOT_DEPLOYMENT_ID, GITHUB_TOKEN and ASTRO_CLIENT_SECRET");
    return;
  }
  if (!llm) console.log("[sentinel] no model: deploy with the AI Gateway or set ANTHROPIC_API_KEY. The deterministic parts still run.");
  else void checkModel();
  const tick = (delayMs: number) => {
    nextAt = new Date(Date.now() + delayMs).toISOString();
    setTimeout(async () => {
      await runSentinel("schedule").catch(() => {});
      tick(INTERVAL_MIN * 60_000);
    }, delayMs);
  };
  tick(60_000);
  console.log(`[sentinel] every ${INTERVAL_MIN} min with ${llm?.model ?? "no model"}; first run in a minute`);
}

export interface Investigation {
  status: "filed" | "matched" | "nothing" | "full";
  issue?: number;
  url?: string;
  summary?: string;
}

/**
 * A focused run for a flagged moment: the improvement check on the bot's traces since `from`, without touching
 * the scheduled runs' state. It files the first new finding with `note` on top, or comments on an open finding
 * the moment matches, or finds nothing. It waits for a scheduled run in progress.
 */
export async function investigate({ from, note }: { from: Date; note: string }, check: Check<ImprovementState> = improvementCheck): Promise<Investigation> {
  if (resetPending()) return { status: "nothing", summary: "A fresh start is under way." };
  if (running) await running.catch(() => {});
  const root = tracer.startTrace("sentinel investigation", { "astro.agent.name": "survival-factory", "session.id": `sentinel-${BOT_ID}` });
  try {
    const saved = check.stateOf(await db.getJSON(STATE));
    const start = from.toISOString();
    const state: ImprovementState = { ...(saved ?? { format: STATE_FORMAT }), format: STATE_FORMAT, lastPulledAt: start };
    const dep = await deployment(BOT_ID);
    const client = new AstropodsClient(API_URL, await accessToken(true));
    const end = new Date().toISOString();
    const outcome = await check.run(
      {
        env: { LOOKBACK_DAYS: "1", MAX_TRACES_PER_ANALYSIS: "40" },
        client,
        deploymentId: BOT_ID,
        deploymentName: dep.display_name || dep.name || BOT_ID,
        deployment: { id: dep.id ?? BOT_ID, build_id: dep.build_id, name: dep.name, display_name: dep.display_name },
        llm,
        end,
        root,
      },
      state,
    ); // its state is not saved: the scheduled runs keep their own window and ledger
    const candidates = outcome.findings.filter((f) => f.fingerprint && f.severity !== "info");
    if (!candidates.length) return { status: "nothing", summary: outcome.summary };
    const filed = await filedFingerprints();
    const b = (await board(true)).value;
    const open = new Set([...(b?.findings ?? []), ...(b?.approved ?? [])].map((i) => i.number));
    const match = candidates.map((f) => filed[f.fingerprint!]).find((n) => n && open.has(n));
    if (match) {
      await comment(match, `${note}\n\nThe sentinel matched the moment to this finding.`);
      return { status: "matched", issue: match, summary: outcome.summary };
    }
    const fresh = candidates.find((f) => !filed[f.fingerprint!]);
    if (!fresh) return { status: "nothing", summary: outcome.summary };
    if ((b?.findings.length ?? 0) >= MAX_OPEN_FINDINGS) return { status: "full", summary: outcome.summary };
    const issue = await createIssue(fresh.title, issueBody(fresh, { start, end }, note), [LABELS.finding.name]);
    filed[fresh.fingerprint!] = issue.number;
    await db.setJSON(FILED, filed);
    await board(true);
    console.log(`[sentinel] a flagged moment filed #${issue.number}: ${fresh.title}`);
    return { status: "filed", issue: issue.number, url: issue.url, summary: outcome.summary };
  } catch (err) {
    root.error(err);
    throw err;
  } finally {
    root.end();
    void tracer.flush();
  }
}
