import { impactOf } from "../../shared/cost.ts";
import { fixPrompt } from "./fixprompt.ts";
import type { Issue, Ledger, RunChanges } from "./ledger.ts";
import { clip, digest } from "../../shared/digest.ts";
import { chatJSON, type LlmConfig } from "../../shared/llm.ts";
import { noopTracer, type Span } from "../../shared/telemetry.ts";
import {
  COMPOSE_SYSTEM,
  DIAGNOSE_SYSTEM,
  PROPOSE_DOMAIN_SYSTEM,
  PROPOSE_PROCEDURE_SYSTEM,
} from "./prompts.ts";
import { computeStats, type EvaluatorRule, flagTraces, isSafetyKey } from "../../shared/signals.ts";
import type { Analysis, AnalysisStage, Cluster, Component, FlaggedTrace, Proposal, Trace } from "./types.ts";

const DIAGNOSE_BUDGET = 90_000;
const PROPOSE_BUDGET = 70_000;
const CONTRAST_BUDGET = 12_000;
const CONTEXT_CHARS = 20_000;
const MAX_CLUSTERS = 8;
const MAX_PROPOSALS = 12;
const DIAGNOSE_TOKENS = 8000;
const PROPOSE_TOKENS = 8000;
const UNFLAGGED_SAMPLE = 25;

const COMPONENTS: Component[] = ["system_prompt", "tool_description", "new_tool", "guardrail", "workflow", "other"];

/** The ledger, for runs on a connected target. */
export interface Memory {
  knownIssues: Issue[];
  /** Records the run's clusters; returns the issue ID of each cluster and what changed. */
  record(clusters: Cluster[]): { changes: RunChanges; issueIds: Map<string, string> };
}

/** The ledger as a run's memory. The run's flag count and usage are read when it records. */
export function ledgerMemory(ledger: Ledger, deploymentId: string, analysis: Analysis, traces: number): Memory {
  return {
    knownIssues: ledger.knownIssues(deploymentId),
    record: (clusters) =>
      ledger.recordRun(
        deploymentId,
        {
          id: analysis.id,
          at: analysis.createdAt,
          build: analysis.build,
          traces,
          flagged: analysis.stats.flagged,
          requestsPerDay: analysis.deploymentUsage?.requestsPerDay,
          costPerDay: analysis.deploymentUsage?.costPerDay,
        },
        clusters,
      ),
  };
}

/** Saves a finished run's proposals and state summary against the issues it recorded. */
export function recordOutcome(ledger: Ledger, analysis: Analysis): void {
  if (!analysis.stateChanges) return;
  const issueIds = new Map(analysis.clusters.flatMap((c) => (c.issueId ? [[c.id, c.issueId] as [string, string]] : [])));
  ledger.addProposals(analysis.id, analysis.createdAt, analysis.build, analysis.proposals, issueIds);
  if (analysis.stateSummary) ledger.setNarrative(analysis.id, analysis.stateSummary);
}

interface RawCluster {
  issue_id?: string | null;
  id?: string;
  title?: string;
  kind?: string;
  severity?: string;
  description?: string;
  root_cause?: string;
  trace_ids?: string[];
}

interface RawProposal {
  title?: string;
  lens?: string;
  cluster_ids?: string[];
  component?: string;
  target?: string;
  change?: string;
  suggested_text?: string;
  evidence_trace_ids?: string[];
  expected_effect?: string;
  confidence?: string;
  risks?: string;
}

interface ProposeReply {
  proposals?: RawProposal[];
  no_change?: { cluster_id?: string; reason?: string }[];
}

/** Runs the whole analysis, writing progress and results into `analysis`. */
export async function runAnalysis(
  analysis: Analysis,
  traces: Trace[],
  context: string,
  llm: LlmConfig | null,
  onUpdate: () => void,
  root: Span = noopTracer.startTrace("analysis"),
  customRules: Record<string, EvaluatorRule> = {},
  memory?: Memory,
): Promise<void> {
  const step = (stage: AnalysisStage, progress: string) => {
    analysis.stage = stage;
    analysis.progress = progress;
    onUpdate();
  };

  step("signals", "Computing failure signals");
  const signals = root.child("signals").input({ traces: traces.length });
  const flagged = flagTraces(traces, customRules);
  analysis.flagged = flagged;
  analysis.stats = computeStats(traces, flagged);
  const { evaluated } = analysis.stats;
  if (evaluated === 0) {
    analysis.notes.push(
      "None of these traces have evaluation results, so flags come only from errors, tool loops, and feedback. Run Auto-evaluate on the agent's Traces page, or ast eval run, for sharper findings.",
    );
  } else if (evaluated < traces.length / 2) {
    analysis.notes.push(
      `Only ${evaluated} of ${traces.length} traces have evaluation results. Run Auto-evaluate on the agent's Traces page, or ast eval run, to cover the rest.`,
    );
  }
  signals.output({ flagged: flagged.length, evaluated, customRules: Object.keys(customRules).length, flags: analysis.stats.flagsByKind }).end();
  const byId = new Map(traces.map((t) => [t.id, t]));
  const flagsById = new Map(flagged.map((f) => [f.traceId, f.flags]));
  const known = new Set(byId.keys());

  if (traces.some((t) => !t.detailed)) {
    analysis.notes.push(
      "Some traces were list entries without steps or evaluations. Export them with the ast command under Analyze a file to include those.",
    );
  }
  if (!llm) {
    analysis.notes.push("No model is configured, so only deterministic signals are shown.");
    return;
  }
  analysis.model = llm.model;
  const agentContext = context.trim() ? clip(context, CONTEXT_CHARS) : "(not provided)";

  step("diagnose", "Diagnosing failure clusters");
  const evidence = flagged.length
    ? prioritize(flagged).map((f) => byId.get(f.traceId)!)
    : sample(traces.filter((t) => t.detailed), UNFLAGGED_SAMPLE);
  if (!flagged.length) {
    analysis.notes.push("No deterministic flags were found, so the model reviewed a sample of traces.");
  }
  const contrast = sample(
    traces.filter((t) => t.detailed && !flagsById.has(t.id) && !evidence.includes(t)),
    6,
  );
  const diagnosis = await chatJSON<{ clusters?: RawCluster[]; healthy_patterns?: string[] }>(
    llm,
    DIAGNOSE_SYSTEM,
    [
      section("STATS", statsBrief(analysis)),
      section("AGENT CONTEXT", agentContext),
      ...(memory?.knownIssues.length ? [section("KNOWN ISSUES (from earlier runs)", knownIssuesBrief(memory.knownIssues))] : []),
      section(flagged.length ? "FLAGGED TRACES" : "SAMPLED TRACES", digests(evidence, flagsById, DIAGNOSE_BUDGET)),
      section("CONTRAST TRACES (no flags)", digests(contrast, flagsById, CONTRAST_BUDGET) || "(none)"),
    ].join("\n\n"),
    analysis.usage,
    DIAGNOSE_TOKENS,
    { parent: root, name: "diagnose" },
  );
  recordInventedIds(root, "diagnose", (diagnosis.clusters ?? []).flatMap((c) => c.trace_ids ?? []), known);
  analysis.clusters = normalizeClusters(diagnosis.clusters ?? [], known).map((c) => ({
    ...c,
    impact: impactOf(c.traceIds, byId, traces.length, analysis.deploymentUsage),
  }));
  analysis.healthyPatterns = (diagnosis.healthy_patterns ?? []).filter((x) => typeof x === "string").slice(0, 8);
  if (memory) {
    const span = root.child("update_state").input({ clusters: analysis.clusters.length, known: memory.knownIssues.length });
    const { changes, issueIds } = memory.record(analysis.clusters);
    for (const c of analysis.clusters) c.issueId = issueIds.get(c.id);
    analysis.stateChanges = changes;
    span.output(changes).end();
  }
  onUpdate();

  if (!analysis.clusters.length) {
    analysis.summary = "The model found no failure pattern with enough evidence to act on.";
    return;
  }

  step("propose", "Proposing procedure and domain fixes");
  const clusterTraces = unique(analysis.clusters.flatMap((c) => c.traceIds)).map((id) => byId.get(id)!);
  const proposeInput = [
    section("STATS", statsBrief(analysis)),
    section("AGENT CONTEXT", agentContext),
    section("CLUSTERS", JSON.stringify(analysis.clusters, null, 2)),
    section("WHAT WORKS TODAY", analysis.healthyPatterns.join("\n") || "(not identified)"),
    section("CLUSTER TRACES", digests(clusterTraces, flagsById, PROPOSE_BUDGET)),
  ].join("\n\n");
  const [procedure, domain] = await Promise.allSettled([
    chatJSON<ProposeReply>(llm, PROPOSE_PROCEDURE_SYSTEM, proposeInput, analysis.usage, PROPOSE_TOKENS, { parent: root, name: "propose_procedure" }),
    chatJSON<ProposeReply>(llm, PROPOSE_DOMAIN_SYSTEM, proposeInput, analysis.usage, PROPOSE_TOKENS, { parent: root, name: "propose_domain" }),
  ]);
  const sets: { lens: Proposal["lens"]; reply: ProposeReply }[] = [];
  for (const [lens, result] of [["procedure", procedure], ["domain", domain]] as const) {
    if (result.status === "fulfilled") sets.push({ lens, reply: result.value });
    else analysis.notes.push(`The ${lens} proposer failed: ${String(result.reason).slice(0, 200)}`);
  }
  if (!sets.length) throw new Error("Both proposers failed.");

  const clusterIds = new Set(analysis.clusters.map((c) => c.id));
  analysis.noChange = sets
    .flatMap((s) => s.reply.no_change ?? [])
    .filter((n) => n.cluster_id && clusterIds.has(n.cluster_id) && n.reason)
    .map((n) => ({ clusterId: n.cluster_id!, reason: n.reason! }));

  const candidates = sets.flatMap(({ lens, reply }) =>
    (reply.proposals ?? []).map((p) => ({ ...p, lens })),
  );
  recordInventedIds(root, "propose", candidates.flatMap((p) => p.evidence_trace_ids ?? []), known);

  step("compose", "Composing the final recommendation");
  if (candidates.length) try {
    const composed = await chatJSON<{ summary?: string; state_summary?: string; proposals?: RawProposal[] }>(
      llm,
      COMPOSE_SYSTEM,
      [
        section("CLUSTERS", JSON.stringify(analysis.clusters, null, 2)),
        section("CANDIDATE PROPOSALS", JSON.stringify(candidates, null, 2)),
        ...(memory ? [section("STATE (how this run moved the agent's issues)", stateBrief(analysis.stateChanges, memory.knownIssues, analysis.clusters))] : []),
      ].join("\n\n"),
      analysis.usage,
      6000,
      { parent: root, name: "compose" },
    );
    recordInventedIds(root, "compose", (composed.proposals ?? []).flatMap((p) => p.evidence_trace_ids ?? []), known);
    analysis.summary = typeof composed.summary === "string" ? composed.summary : "";
    if (memory && typeof composed.state_summary === "string" && composed.state_summary.trim()) analysis.stateSummary = composed.state_summary.trim();
    analysis.proposals = normalizeProposals(composed.proposals ?? [], known, clusterIds);
  } catch (error) {
    analysis.notes.push(`Composition failed, so proposals are shown unmerged: ${String(error).slice(0, 200)}`);
    analysis.proposals = normalizeProposals(candidates, known, clusterIds);
  }
  const dropped = candidates.length - analysis.proposals.length;
  if (dropped > 0) {
    analysis.notes.push(`${dropped} candidate proposals were merged or dropped for weak evidence.`);
  }

  // Every cluster ends with a fix or a stated reason for none.
  const uncovered = uncoveredClusters(analysis);
  if (uncovered.length) {
    step("compose", `Proposing fixes for ${uncovered.length} remaining clusters`);
    const added = await fillGaps(llm, analysis, uncovered, { byId, flagsById, agentContext, known, clusterIds, root });
    analysis.proposals = [...analysis.proposals, ...added].map((p, i) => ({ ...p, rank: i + 1 }));
  }
  for (const c of uncoveredClusters(analysis)) {
    analysis.noChange.push({ clusterId: c.id, reason: "No fix with enough evidence was proposed for this cluster." });
  }
  const agentName = analysis.source?.deploymentName ?? analysis.label;
  analysis.proposals = analysis.proposals.map((p) => ({ ...p, prompt: fixPrompt(p, analysis.clusters, agentName) }));
  if (!analysis.proposals.length && !analysis.summary) {
    analysis.summary = "The proposers concluded that the evidence does not justify a change.";
  }
}

function uncoveredClusters(analysis: Analysis): Cluster[] {
  return analysis.clusters.filter(
    (c) => !analysis.proposals.some((p) => p.clusterIds.includes(c.id)) && !analysis.noChange.some((n) => n.clusterId === c.id),
  );
}

/**
 * Asks the matching proposer again, for only the clusters left without a fix:
 * a single call over every cluster tends to cover some and skip others.
 */
async function fillGaps(
  llm: LlmConfig,
  analysis: Analysis,
  uncovered: Cluster[],
  ctx: {
    byId: Map<string, Trace>;
    flagsById: Map<string, FlaggedTrace["flags"]>;
    agentContext: string;
    known: Set<string>;
    clusterIds: Set<string>;
    root: Span;
  },
): Promise<Proposal[]> {
  const groups: { lens: Proposal["lens"]; system: string; clusters: Cluster[] }[] = [
    { lens: "procedure", system: PROPOSE_PROCEDURE_SYSTEM, clusters: uncovered.filter((c) => c.kind !== "domain") },
    { lens: "domain", system: PROPOSE_DOMAIN_SYSTEM, clusters: uncovered.filter((c) => c.kind === "domain") },
  ];
  const results = await Promise.allSettled(
    groups
      .filter((g) => g.clusters.length)
      .map(async (g) => {
        const traces = unique(g.clusters.flatMap((c) => c.traceIds)).map((id) => ctx.byId.get(id)!);
        const reply = await chatJSON<ProposeReply>(
          llm,
          g.system,
          [
            section("YOUR TASK", "These clusters have no proposed fix yet. Propose at least one fix for each cluster, or list it under no_change with a reason."),
            section("AGENT CONTEXT", ctx.agentContext),
            section("CLUSTERS", JSON.stringify(g.clusters, null, 2)),
            section("WHAT WORKS TODAY", analysis.healthyPatterns.join("\n") || "(not identified)"),
            section("CLUSTER TRACES", digests(traces, ctx.flagsById, PROPOSE_BUDGET)),
          ].join("\n\n"),
          analysis.usage,
          PROPOSE_TOKENS,
          { parent: ctx.root, name: `propose_gaps_${g.lens}` },
        );
        recordInventedIds(ctx.root, `gaps_${g.lens}`, (reply.proposals ?? []).flatMap((p) => p.evidence_trace_ids ?? []), ctx.known);
        const ids = new Set(g.clusters.map((c) => c.id));
        for (const n of reply.no_change ?? []) {
          if (n.cluster_id && ids.has(n.cluster_id) && n.reason) analysis.noChange.push({ clusterId: n.cluster_id, reason: n.reason });
        }
        return normalizeProposals((reply.proposals ?? []).map((p) => ({ ...p, lens: g.lens })), ctx.known, ctx.clusterIds, g.clusters.length * 2);
      }),
  );
  const added: Proposal[] = [];
  for (const r of results) {
    if (r.status === "fulfilled") added.push(...r.value);
    else analysis.notes.push(`Proposing fixes for the remaining clusters failed: ${String(r.reason).slice(0, 200)}`);
  }
  return added;
}

/**
 * Records, as a WARNING span, trace IDs the model cited that aren't in the
 * input. They're dropped before anyone sees them, but they show the model
 * inventing evidence, which the sentinel can then find in its own traces.
 */
function recordInventedIds(root: Span, step: string, cited: string[], known: Set<string>): void {
  const invented = unique(cited.filter((id) => typeof id === "string" && !known.has(id)));
  if (!invented.length) return;
  root
    .child(`validate_${step}`)
    .input({ cited: cited.length })
    .output({ invented: invented.slice(0, 20) })
    .set("improvement.invented_trace_ids", invented.length)
    .warn(`The model cited ${invented.length} trace IDs that are not in the input.`)
    .end();
}

function normalizeClusters(raw: RawCluster[], known: Set<string>): Cluster[] {
  const seen = new Set<string>();
  const clusters: Cluster[] = [];
  for (const [index, c] of raw.entries()) {
    const traceIds = unique((c.trace_ids ?? []).filter((id) => known.has(id)));
    if (!traceIds.length || !c.title) continue;
    let id = typeof c.id === "string" && c.id ? c.id : `c${index + 1}`;
    if (seen.has(id)) id = `${id}-${index + 1}`;
    seen.add(id);
    clusters.push({
      id,
      title: c.title,
      kind: oneOf(c.kind, ["procedure", "domain", "safety"], "procedure"),
      matchedIssueId: typeof c.issue_id === "string" && c.issue_id ? c.issue_id : undefined,
      severity: oneOf(c.severity, ["high", "medium", "low"], "medium"),
      description: c.description ?? "",
      rootCause: c.root_cause ?? "",
      traceIds,
    });
  }
  return clusters.slice(0, MAX_CLUSTERS);
}

function normalizeProposals(raw: RawProposal[], known: Set<string>, clusterIds: Set<string>, max = MAX_PROPOSALS): Proposal[] {
  const proposals: Proposal[] = [];
  for (const p of raw) {
    const evidence = unique((p.evidence_trace_ids ?? []).filter((id) => known.has(id)));
    if (!evidence.length || !p.title || !p.change) continue;
    proposals.push({
      rank: proposals.length + 1,
      title: p.title,
      lens: oneOf(p.lens, ["procedure", "domain"], "procedure"),
      clusterIds: (p.cluster_ids ?? []).filter((id) => clusterIds.has(id)),
      component: oneOf(p.component, COMPONENTS, "other"),
      target: p.target ?? "",
      change: p.change,
      suggestedText: p.suggested_text ?? "",
      evidenceTraceIds: evidence,
      expectedEffect: p.expected_effect ?? "",
      confidence: oneOf(p.confidence, ["high", "medium", "low"], "low"),
      risks: p.risks ?? "",
    });
    if (proposals.length === max) break;
  }
  return proposals;
}

/** Safety flags first, then traces with the most flags. */
function prioritize(flagged: FlaggedTrace[]): FlaggedTrace[] {
  const weight = (f: FlaggedTrace) =>
    f.flags.length + (f.flags.some((x) => x.kind === "evaluator" && isSafetyKey(x.key)) ? 100 : 0);
  return [...flagged].sort((a, b) => weight(b) - weight(a));
}

function digests(traces: Trace[], flagsById: Map<string, FlaggedTrace["flags"]>, budget: number): string {
  const parts: string[] = [];
  let used = 0;
  for (const t of traces) {
    const d = digest(t, flagsById.get(t.id));
    if (used + d.length > budget && parts.length) break;
    parts.push(d);
    used += d.length;
  }
  const omitted = traces.length - parts.length;
  return parts.join("\n\n") + (omitted > 0 ? `\n\n(${omitted} more traces omitted for length)` : "");
}

function statsBrief(analysis: Analysis): string {
  const s = analysis.stats;
  const u = analysis.deploymentUsage;
  return JSON.stringify(
    {
      traces: s.traces,
      flagged: s.flagged,
      window: [s.firstTimestamp, s.lastTimestamp],
      avg_latency_ms: s.avgLatencyMs && Math.round(s.avgLatencyMs),
      flags: s.flagsByKey,
      evaluator_values: s.evaluatorValues,
      sample_usage: {
        total_tokens: s.totalTokens,
        total_cost_usd: round(s.totalCost),
        avg_tokens_per_trace: s.avgTokensPerTrace,
        p95_tokens_per_trace: s.p95TokensPerTrace,
        min_input_tokens_per_model_call: s.minInputTokensPerCall,
        median_input_tokens_per_model_call: s.medianInputTokensPerCall,
        flagged_tokens: s.flaggedTokens,
        flagged_cost_usd: round(s.flaggedCost),
        models: s.models,
      },
      deployment_usage_30d: u
        ? {
            requests_per_day: u.requestsPerDay,
            tokens_per_day: u.tokensPerDay,
            model_spend_usd_per_day: u.costPerDay,
            tokens_per_request: u.tokensPerRequest,
            input_tokens_per_request: u.inputTokensPerRequest,
            output_tokens_per_request: u.outputTokensPerRequest,
            spend_usd_this_period_vs_prior: u.periodCostUsd !== undefined ? [u.periodCostUsd, u.priorPeriodCostUsd] : undefined,
            cost_usd_per_request: u.costPerRequest,
            requests_per_day_last_7_vs_prior_7: u.trend && [u.trend.last7PerDay, u.trend.prior7PerDay],
            spend_by_model_usd: u.models,
          }
        : "not available",
    },
    null,
    1,
  );
}

function knownIssuesBrief(issues: Issue[]): string {
  return JSON.stringify(
    issues.map((i) => ({
      issue_id: i.id,
      title: i.title,
      kind: i.kind,
      status: i.status,
      root_cause: i.rootCause,
      last_share_of_traces: i.sightings.at(-1)?.share,
      fixes_proposed: i.proposals.map((p) => p.title).slice(-3),
    })),
    null,
    1,
  );
}

function stateBrief(changes: RunChanges | undefined, known: Issue[], clusters: Cluster[]): string {
  if (!changes) return "(not recorded)";
  const title = new Map<string, string>([...known.map((i) => [i.id, i.title] as const), ...clusters.flatMap((c) => (c.issueId ? [[c.issueId, c.title] as const] : []))]);
  const names = (ids: string[]) => ids.map((id) => title.get(id) ?? id);
  return JSON.stringify(
    {
      new: names(changes.new),
      back_after_resolved: names(changes.regressed),
      worsening: names(changes.worsening),
      improving: names(changes.improving),
      ongoing: names(changes.ongoing),
      not_seen_this_run: names(changes.quiet),
      resolved: names(changes.resolved),
      build_changed: changes.buildChanged ?? null,
    },
    null,
    1,
  );
}

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function sample<T>(items: T[], n: number): T[] {
  if (items.length <= n) return items;
  const step = items.length / n;
  return Array.from({ length: n }, (_, i) => items[Math.floor(i * step)]!);
}

function section(title: string, body: string): string {
  return `# ${title}\n\n${body}`;
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}
