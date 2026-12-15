import type { EvaluatorResult, Observation, Score, Trace } from "./types.ts";

// Reads what `ast agent trace --json` prints, which is also what the
// Astropods API returns: a list response ({traces: [...]}), single trace
// details ({trace, observations, scores, evaluation}), arrays of either, or
// JSONL with one of them per line.

type Raw = Record<string, any>;

export class BundleError extends Error {}

export function parseBundle(text: string): Trace[] {
  return tracesFromItems(readItems(text));
}

/** Normalizes API-shaped objects, keeping the detailed copy of each trace. */
export function tracesFromItems(items: unknown[]): Trace[] {
  const byId = new Map<string, Trace>();
  for (const item of items.flatMap(flatten)) {
    const trace = normalize(item);
    if (!trace || isCompanionTrace(trace)) continue;
    const previous = byId.get(trace.id);
    if (!previous || (trace.detailed && !previous.detailed)) byId.set(trace.id, trace);
  }
  return [...byId.values()].sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""));
}

/** A companion's own run (the sentinel's `sentinel_run`), which lands in the agent's traces but isn't the agent's work. */
export function isCompanionTrace(trace: Trace): boolean {
  if (trace.name === "sentinel_run") return true;
  const meta = JSON.stringify(trace.metadata ?? null);
  return /"astro\.component"\s*:\s*"companion"/.test(meta);
}

function readItems(text: string): Raw[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  try {
    return flatten(JSON.parse(trimmed));
  } catch {
    const items: Raw[] = [];
    trimmed.split(/\r?\n/).forEach((line, index) => {
      if (!line.trim()) return;
      try {
        items.push(...flatten(JSON.parse(line)));
      } catch {
        throw new BundleError(`Line ${index + 1} is not valid JSON.`);
      }
    });
    return items;
  }
}

function flatten(value: unknown): Raw[] {
  if (Array.isArray(value)) return value.flatMap(flatten);
  if (value && typeof value === "object") {
    const object = value as Raw;
    if (Array.isArray(object.traces)) return object.traces.flatMap(flatten);
    return [object];
  }
  return [];
}

function normalize(item: Raw): Trace | null {
  if (item.trace && typeof item.trace === "object") return fromDetail(item);
  if (typeof item.trace_id === "string") return fromListEntry(item);
  return null;
}

function fromDetail(item: Raw): Trace | null {
  const t = item.trace as Raw;
  if (typeof t.trace_id !== "string") return null;
  return {
    id: t.trace_id,
    name: str(t.name),
    timestamp: optStr(t.timestamp),
    latencyMs: optNum(t.latency_ms),
    cost: optNum(t.total_cost),
    input: t.input,
    output: t.output,
    sessionId: optStr(t.session_id),
    userId: optStr(t.user_id),
    tags: Array.isArray(t.tags) ? t.tags.filter((x: unknown) => typeof x === "string") : [],
    metadata: t.metadata,
    observations: arr(item.observations).map(toObservation),
    scores: arr(item.scores).flatMap(toScore),
    evaluators: toEvaluators(item.evaluation),
    detailed: true,
  };
}

function fromListEntry(e: Raw): Trace {
  return {
    id: e.trace_id,
    name: str(e.name),
    timestamp: optStr(e.timestamp),
    status: optStr(e.status),
    latencyMs: optNum(e.latency_ms),
    cost: optNum(e.total_cost),
    input: e.input,
    output: e.output,
    userId: optStr(e.user_id),
    tags: [],
    observations: [],
    scores: [],
    evaluators: [],
    detailed: false,
  };
}

export function toObservation(o: Raw): Observation {
  return {
    id: str(o.id),
    parentId: optStr(o.parent_id),
    type: str(o.type),
    name: str(o.name),
    startTime: optStr(o.start_time),
    latencyMs: optNum(o.latency_ms),
    level: optStr(o.level),
    statusMessage: optStr(o.status_message),
    input: o.input,
    output: o.output,
    model: optStr(o.model),
    cost: optNum(o.cost),
    metadata: o.metadata,
    modelParameters: o.model_parameters,
    usage: toUsage(o.usage),
  };
}

function toUsage(u: Raw | undefined): Observation["usage"] {
  if (!u || typeof u !== "object") return undefined;
  const usage = { input: optNum(u.input ?? u.input_tokens), output: optNum(u.output ?? u.output_tokens), total: optNum(u.total ?? u.total_tokens) };
  return usage.input === undefined && usage.output === undefined && usage.total === undefined ? undefined : usage;
}

function toScore(s: Raw): Score[] {
  return typeof s?.name === "string" && typeof s.value === "number"
    ? [{ name: s.name, value: s.value, comment: optStr(s.comment) }]
    : [];
}

function toEvaluators(evaluation: Raw | undefined): EvaluatorResult[] {
  if (!evaluation || typeof evaluation !== "object") return [];
  const results: EvaluatorResult[] = arr(evaluation.run?.evaluators)
    .filter((e) => typeof e?.key === "string" && e.status !== "failed")
    .map((e) => ({
      key: e.key,
      label: optStr(e.label),
      status: optStr(e.status),
      value: unwrap(e.value),
      explanation: optStr(e.explanation),
      confidence: optNum(e.confidence),
      source: "evaluator" as const,
    }));
  for (const output of arr(evaluation.human_review?.outputs)) {
    if (typeof output?.key !== "string") continue;
    results.push({ key: output.key, value: unwrap(output.value), source: "human" });
  }
  return results;
}

/** Evaluator values arrive raw; some are wrapped as {value: ...}. */
export function unwrap(value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value) && "value" in value) {
    return (value as Raw).value;
  }
  return value;
}

function arr(value: unknown): Raw[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optStr(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function optNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
