import {
  byteSize,
  type Check,
  type CheckContext,
  type CheckOutcome,
  errorMessage,
  fingerprint,
  MAX_FINDING_TRACES,
  MAX_FINDINGS,
  type SentinelFinding,
  slug,
  unique,
} from "../../shared/check.ts";
import { type DetectedContext, formatContext } from "../../shared/context.ts";
import type { EvaluatorRules } from "../../shared/evaluators.ts";
import { pullTraces } from "../../shared/pull.ts";
import { computeStats } from "../../shared/signals.ts";
import { readEvaluatorRules, readUsage, type TargetReads } from "../../shared/targetreads.ts";
import { ledgerMemory, recordOutcome, runAnalysis } from "./analyze.ts";
import { Ledger, type LedgerExport } from "./ledger.ts";
import type { Analysis, Cluster, Component, Proposal } from "./types.ts";

export const STATE_FORMAT = "midcourse-companion/v1";

export interface ImprovementState {
  format: typeof STATE_FORMAT;
  /** The end of the last window read, so the next run starts there. */
  lastPulledAt?: string;
  ledger?: LedgerExport;
  detected?: DetectedContext;
  evaluatorRules?: EvaluatorRules;
}

type Outcome = CheckOutcome<ImprovementState>;

export const improvementCheck: Check<ImprovementState> = {
  name: "improvement",
  stateOf: (raw) => ((raw as ImprovementState | undefined)?.format === STATE_FORMAT ? (raw as ImprovementState) : undefined),
  run: runImprovement,
  trimState,
};

/** Reads only the traces that arrived since the last run, and tracks issues across runs in the ledger. */
async function runImprovement(ctx: CheckContext, state: ImprovementState | undefined): Promise<Outcome> {
  const { env, client, deploymentId, root, end, llm } = ctx;
  const maxTraces = Number(env.MAX_TRACES_PER_ANALYSIS ?? 300);
  const lookbackDays = Number(env.LOOKBACK_DAYS ?? 7);
  const start = state?.lastPulledAt ?? new Date(Date.parse(end) - lookbackDays * 86400_000).toISOString();
  root.input({ deploymentId, start, end, max: maxTraces });

  const fetchSpan = root.child("fetch_traces", "tool").input({ deploymentId, start, end, max: maxTraces });
  let pulled;
  try {
    pulled = await pullTraces(client, deploymentId, { start, end, max: maxTraces });
  } catch (e) {
    fetchSpan.error(e).end();
    throw e;
  }
  const { traces } = pulled;
  fetchSpan.output({ traces: traces.length, toolStepsRead: pulled.enrichedSteps, tracesFailed: pulled.failedTraces }).end();
  const next: ImprovementState = { ...(state ?? { format: STATE_FORMAT }), format: STATE_FORMAT, lastPulledAt: end };
  if (pulled.detected) next.detected = pulled.detected;
  if (!traces.length) {
    const usage = { calls: 0, promptTokens: 0, completionTokens: 0 };
    return { status: "skipped", summary: `No new traces since ${start}.`, traces: 0, findings: [], notes: [], usage, state: next };
  }

  const notes = [`Pulled ${traces.length} traces from Astropods, ${start} to ${end}, and read ${pulled.enrichedSteps} tool steps.`];
  notes.push(
    next.detected
      ? `Used the system prompt and tools detected in trace ${next.detected.traceId}.`
      : "No system prompt or tools were found in the traces, so fixes can't quote the agent's prompt.",
  );
  if (pulled.failedSteps) notes.push(`${pulled.failedSteps} tool steps couldn't be read.`);
  if (pulled.failedTraces) notes.push(`${pulled.failedTraces} traces couldn't be read from Astropods, so the analysis leaves them out.`);
  const reads: TargetReads = { client, deploymentId, root, notes, errorMessage };
  const { rules, cache } = await readEvaluatorRules(reads, llm, start, end, state?.evaluatorRules);
  if (cache) next.evaluatorRules = cache;
  const deploymentUsage = await readUsage(reads);

  const analysis: Analysis = {
    id: crypto.randomUUID(),
    label: `${ctx.deploymentName} · sentinel · ${end.slice(0, 16).replace("T", " ")} UTC`,
    createdAt: end,
    status: "running",
    progress: "Queued",
    source: { kind: "astropods", deploymentId, deploymentName: ctx.deploymentName, start, end, trigger: "schedule" },
    hasContext: !!next.detected,
    stats: computeStats(traces, []),
    deploymentUsage,
    build: ctx.deployment?.build_id || undefined,
    flagged: [],
    clusters: [],
    proposals: [],
    noChange: [],
    healthyPatterns: [],
    summary: "",
    notes,
    usage: { calls: 0, promptTokens: 0, completionTokens: 0 },
  };
  root.set("improvement.analysis_id", analysis.id).set("improvement.traces", traces.length);

  const ledger = new Ledger(null);
  try {
    if (state?.ledger) ledger.import(deploymentId, state.ledger);
  } catch (e) {
    notes.push(`The saved state couldn't be read, so this run starts a new issue ledger: ${errorMessage(e)}`);
  }
  const known = ledger.knownIssues(deploymentId);
  const memory = llm ? ledgerMemory(ledger, deploymentId, analysis, traces.length) : undefined;
  await runAnalysis(analysis, traces, next.detected ? formatContext(next.detected) : "", llm, () => {}, root, rules, memory);
  recordOutcome(ledger, analysis);
  if (memory) next.ledger = ledger.export(deploymentId);
  root
    .set("improvement.flagged", analysis.stats.flagged)
    .set("improvement.proposals", analysis.proposals.length)
    .set("gen_ai.usage.input_tokens", analysis.usage.promptTokens)
    .set("gen_ai.usage.output_tokens", analysis.usage.completionTokens);

  return {
    status: "done",
    summary: verdict(analysis),
    traces: traces.length,
    findings: findingsOf(analysis, known),
    notes: [...(analysis.stateSummary ? [analysis.stateSummary] : []), ...analysis.notes],
    usage: analysis.usage,
    ...(next.detected ? { tools: next.detected.tools.map((t) => t.name) } : {}),
    state: next,
    ...(memory
      ? {
          resolution: {
            kind: "ledger" as const,
            resolved: (analysis.stateChanges?.resolved ?? []).map((id) => fingerprint("improvement", "issue", id)),
            stillResolved: ledger.issues(deploymentId).filter((i) => i.status === "resolved").map((i) => fingerprint("improvement", "issue", i.id)),
          },
        }
      : {}),
  };
}

/** One plain sentence: the first of the compose summary, else one from the numbers. */
export function verdict(analysis: Analysis): string {
  const first = analysis.summary.trim().match(/^[\s\S]*?[.!?](?=\s|$)/)?.[0] ?? analysis.summary.trim();
  if (first) return first;
  const { traces, flagged } = analysis.stats;
  if (!analysis.usage.calls) return `${flagged} of ${traces} traces were flagged; no model is configured, so there is no diagnosis.`;
  const issues = analysis.clusters.length;
  return issues ? `Found ${issues} ${issues === 1 ? "issue" : "issues"} in ${traces} traces.` : `No issues found in ${traces} traces.`;
}

const ESCALATED = new Set(["new", "regressed", "worsening"]);

/** The ledger's issue ID when the run recorded one; else the cluster's kind and title. */
function issueFingerprint(c: Cluster): string {
  return c.issueId ? fingerprint("improvement", "issue", c.issueId) : fingerprint("improvement", "cluster", c.kind, slug(c.title));
}

/**
 * One finding per issue the run found, with its best fix's coding-agent
 * prompt; then fixes tied to no issue, one per component; then issues the run
 * resolved. A fix tied to no issue joins the issue whose traces it shares most.
 */
export function findingsOf(analysis: Analysis, known: { id: string; title: string }[]): SentinelFinding[] {
  const changes = analysis.stateChanges;
  const statusOf = (issueId: string | undefined) => {
    if (!issueId || !changes) return undefined;
    if (changes.new.includes(issueId)) return "new";
    if (changes.regressed.includes(issueId)) return "regressed";
    if (changes.worsening.includes(issueId)) return "worsening";
    return "seen";
  };
  const clusterIds = new Set(analysis.clusters.map((c) => c.id));
  const attached = new Map<string, Proposal[]>();
  const byComponent = new Map<Component, Proposal[]>();
  for (const p of analysis.proposals.filter((p) => !p.clusterIds.some((id) => clusterIds.has(id)))) {
    const host = closestCluster(p, analysis.clusters);
    if (host) attached.set(host.id, [...(attached.get(host.id) ?? []), p]);
    else byComponent.set(p.component, [...(byComponent.get(p.component) ?? []), p]);
  }
  const findings: SentinelFinding[] = analysis.clusters.map((c) => {
    const tied = analysis.proposals.find((p) => p.clusterIds.includes(c.id));
    const fixes = [...(tied ? [tied] : []), ...(attached.get(c.id) ?? [])];
    const status = statusOf(c.issueId);
    return {
      title: c.title,
      severity: c.severity === "high" && (!status || ESCALATED.has(status)) ? "fail" : "warn",
      why: [c.description, c.rootCause && `Likely cause: ${c.rootCause}`].filter(Boolean).join(" "),
      traces: unique([...c.traceIds, ...fixes.flatMap((p) => p.evidenceTraceIds)]).slice(0, MAX_FINDING_TRACES),
      fingerprint: issueFingerprint(c),
      ...fixFields(fixes),
    };
  });
  for (const [component, proposals] of byComponent) {
    const [first, ...rest] = proposals as [Proposal, ...Proposal[]];
    findings.push({
      title: first.title,
      severity: "warn",
      why: [first.change, ...rest.map((p) => `Also: ${p.title.replace(/[.!?]+$/, "")}.`)].join(" "),
      traces: unique(proposals.flatMap((p) => p.evidenceTraceIds)).slice(0, MAX_FINDING_TRACES),
      fingerprint: fingerprint("improvement", "proposal", component),
      ...fixFields(proposals),
    });
  }
  const titles = new Map(known.map((i) => [i.id, i.title]));
  for (const id of changes?.resolved ?? []) {
    const title = titles.get(id);
    if (title) findings.push({ title, severity: "info", why: "Resolved: not seen in the last two runs.", fingerprint: fingerprint("improvement", "issue", id) });
  }
  return findings.slice(0, MAX_FINDINGS);
}

/** The cluster sharing the most evidence traces with the proposal, the earliest on a tie; none when no trace is shared. */
export function closestCluster(p: Proposal, clusters: Cluster[]): Cluster | undefined {
  const evidence = new Set(p.evidenceTraceIds);
  let best: Cluster | undefined;
  let most = 0;
  for (const c of clusters) {
    const shared = c.traceIds.filter((id) => evidence.has(id)).length;
    if (shared > most) [best, most] = [c, shared];
  }
  return best;
}

/** The first fix's prompt as a code change, with one line for each further fix. */
function fixFields(fixes: Proposal[]): Pick<SentinelFinding, "prompt" | "action" | "label"> {
  const [first, ...rest] = fixes.filter((p) => p.prompt);
  if (!first) return {};
  const also = rest.map((p) => `Also proposed (${[p.component.replace(/_/g, " "), p.target].filter(Boolean).join(", ")}): ${p.change}`);
  return { prompt: [first.prompt!, ...also].join("\n\n"), action: { type: "code_change" }, label: "improvement" };
}

/** Keeps the state under a byte budget: drops the oldest runs first, then the detected context. */
export function trimState(state: ImprovementState, maxBytes: number): ImprovementState {
  let next: ImprovementState = state.ledger ? { ...state, ledger: { ...state.ledger } } : { ...state };
  while (byteSize(next) > maxBytes && next.ledger && next.ledger.runs.length > 1) {
    const ledger = next.ledger;
    const oldest = [...ledger.runs].sort((a, b) => String(a.at).localeCompare(String(b.at)))[0]!;
    const runs = ledger.runs.filter((r) => r !== oldest);
    const sightings = ledger.sightings.filter((s) => s.run_id !== oldest.id);
    const proposals = ledger.proposals.filter((p) => p.run_id !== oldest.id);
    const live = new Set(sightings.map((s) => s.issue_id));
    next = { ...next, ledger: { ...ledger, runs, sightings, proposals, issues: ledger.issues.filter((i) => live.has(i.id)) } };
  }
  if (byteSize(next) > maxBytes) next = { ...next, detected: undefined };
  if (byteSize(next) > maxBytes) next = { ...next, evaluatorRules: undefined };
  if (byteSize(next) > maxBytes) next = { ...next, ledger: undefined };
  return next;
}
