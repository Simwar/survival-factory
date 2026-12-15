import type { EvaluatorResult, Flag, FlagKind, FlaggedTrace, Observation, Score, Stats, Trace, Usage } from "../../shared/types.ts";

export type { EvaluatorResult, Flag, FlagKind, FlaggedTrace, Observation, Score, Stats, Trace, Usage } from "../../shared/types.ts";

export interface Cluster {
  id: string;
  title: string;
  kind: "procedure" | "domain" | "safety";
  severity: "high" | "medium" | "low";
  description: string;
  rootCause: string;
  traceIds: string[];
  /** Computed from the traces, never by the model. */
  impact?: import("../../shared/cost.ts").Impact;
  /** The known issue the model said this cluster is. Checked against the ledger before use. */
  matchedIssueId?: string;
  /** The ledger's issue ID for this cluster, set once the run is recorded. */
  issueId?: string;
}

export type Component =
  | "system_prompt"
  | "tool_description"
  | "new_tool"
  | "guardrail"
  | "workflow"
  | "other";

export interface Proposal {
  rank: number;
  title: string;
  lens: "procedure" | "domain";
  clusterIds: string[];
  component: Component;
  target: string;
  change: string;
  suggestedText: string;
  evidenceTraceIds: string[];
  expectedEffect: string;
  confidence: "high" | "medium" | "low";
  risks: string;
  /** The prompt for a coding agent, in a fixed frame (fixprompt.ts). */
  prompt?: string;
}

export type AnalysisStage = "signals" | "diagnose" | "propose" | "compose";

export interface Analysis {
  id: string;
  label: string;
  createdAt: string;
  finishedAt?: string;
  status: "running" | "done" | "failed";
  /** The step running now, or the last one reached. */
  stage?: AnalysisStage;
  progress: string;
  /** Set when the check pulled the traces from Astropods. */
  source?: { kind: "astropods"; deploymentId: string; deploymentName: string; start: string; end: string; trigger: "schedule" | "manual" };
  error?: string;
  model?: string;
  hasContext: boolean;
  stats: Stats;
  /** The deployment's last 30 days of requests, tokens and spend, when it was read. */
  deploymentUsage?: import("../../shared/cost.ts").UsageSummary;
  /** The target's build when the traces were pulled. */
  build?: string;
  /** How this run moved the agent's issues, when it updated the ledger. */
  stateChanges?: import("./ledger.ts").RunChanges;
  /** The model's few sentences on how the agent's issues changed. */
  stateSummary?: string;
  flagged: FlaggedTrace[];
  clusters: Cluster[];
  proposals: Proposal[];
  noChange: { clusterId: string; reason: string }[];
  healthyPatterns: string[];
  summary: string;
  notes: string[];
  usage: Usage;
}
