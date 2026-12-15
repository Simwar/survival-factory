export interface Observation {
  id: string;
  parentId?: string;
  type: string;
  name: string;
  startTime?: string;
  latencyMs?: number;
  level?: string;
  statusMessage?: string;
  input?: unknown;
  output?: unknown;
  model?: string;
  cost?: number;
  metadata?: unknown;
  modelParameters?: unknown;
  /** True once the step's input and output were read (from the observation route, or a bundle that had them). */
  fetched?: boolean;
  /** Token counts, on model calls. */
  usage?: { input?: number; output?: number; total?: number };
}

export interface EvaluatorResult {
  key: string;
  label?: string;
  status?: string;
  value: unknown;
  explanation?: string;
  confidence?: number;
  source: "evaluator" | "human";
}

export interface Score {
  name: string;
  value: number;
  comment?: string;
}

export interface Trace {
  id: string;
  name: string;
  timestamp?: string;
  status?: string;
  latencyMs?: number;
  cost?: number;
  input?: unknown;
  output?: unknown;
  sessionId?: string;
  userId?: string;
  tags: string[];
  metadata?: unknown;
  observations: Observation[];
  scores: Score[];
  evaluators: EvaluatorResult[];
  /** False when the bundle held only a list entry, without observations. */
  detailed: boolean;
}

export interface Usage {
  calls: number;
  promptTokens: number;
  completionTokens: number;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** The parameter schema, when the model call carried it. */
  schema?: unknown;
}

export type FlagKind = "error" | "evaluator" | "negative_feedback" | "tool_loop" | "slow" | "expensive";

export interface Flag {
  kind: FlagKind;
  key: string;
  detail: string;
}

export interface FlaggedTrace {
  traceId: string;
  name: string;
  timestamp?: string;
  flags: Flag[];
}

export interface Stats {
  traces: number;
  detailed: number;
  /** Traces with at least one evaluator result or human review. */
  evaluated: number;
  flagged: number;
  firstTimestamp?: string;
  lastTimestamp?: string;
  avgLatencyMs?: number;
  p95LatencyMs?: number;
  totalCost: number;
  /** Tokens across the traces, from their model calls. */
  totalTokens: number;
  avgTokensPerTrace?: number;
  p95TokensPerTrace?: number;
  /** Input tokens of the smallest model call: about the size of the always-on prompt and tool definitions. */
  minInputTokensPerCall?: number;
  medianInputTokensPerCall?: number;
  flaggedTokens: number;
  flaggedCost: number;
  flagsByKind: Record<string, number>;
  flagsByKey: Record<string, number>;
  evaluatorValues: Record<string, Record<string, number>>;
  models: Record<string, number>;
}
