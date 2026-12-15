import { isAuthError, type AstropodsClient } from "./astropods.ts";
import { tracesFromItems } from "./bundle.ts";
import { type DetectedContext, extractContext } from "./context.ts";
import { flagTraces } from "./signals.ts";
import type { Observation, Trace } from "./types.ts";

const PAGE_SIZE = 100; // the API's maximum
const DETAIL_CONCURRENCY = 4;
// The trace detail endpoint omits every observation's input and output, so
// tool steps are fetched one by one, within these limits.
const ENRICHED_TRACES = 40;
const TOOL_STEPS_PER_TRACE = 6;
const CONTEXT_CANDIDATES = 4;

export interface PullOptions {
  start?: string;
  end?: string;
  max: number;
  onProgress?: (message: string) => void;
}

export interface PullResult {
  traces: Trace[];
  /** The target's system prompt and tools, when an observation carried them. */
  detected: DetectedContext | null;
  enrichedSteps: number;
  failedSteps: number;
  /** Listed traces whose detail or evaluation couldn't be read, even after retries. */
  failedTraces: number;
}

/**
 * Reads a deployment's traces in a window, newest first up to `max`, each with
 * its steps and evaluation; fills in tool steps' inputs and outputs, flagged
 * traces first; and detects the agent's context from a model call.
 */
export async function pullTraces(client: AstropodsClient, deploymentId: string, options: PullOptions): Promise<PullResult> {
  const listed: { id: string; timestamp: string }[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await client.listTraces(deploymentId, { start: options.start, end: options.end, limit: PAGE_SIZE, offset });
    const traces = page.traces ?? [];
    for (const t of traces) listed.push({ id: t.trace_id, timestamp: t.timestamp ?? "" });
    options.onProgress?.(`Listed ${listed.length} traces`);
    if (traces.length < PAGE_SIZE || listed.length >= options.max * 2) break;
  }

  const ids = [...new Map(listed.map((t) => [t.id, t])).values()]
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    .slice(0, options.max)
    .map((t) => t.id);

  const items: unknown[] = [];
  let done = 0;
  let failedTraces = 0;
  let lastFailure = "";
  await mapLimit(ids, DETAIL_CONCURRENCY, async (traceId) => {
    try {
      const [detail, evaluation] = await Promise.all([
        client.getTrace(deploymentId, traceId),
        client.getTraceEvaluation(deploymentId, traceId),
      ]);
      items.push(evaluation ? { ...detail, evaluation } : detail);
    } catch (error) {
      if (isAuthError(error)) throw error;
      failedTraces += 1;
      lastFailure = error instanceof Error ? error.message : String(error);
    }
    done += 1;
    if (done % 10 === 0 || done === ids.length) options.onProgress?.(`Fetched ${done} of ${ids.length} traces`);
  });
  if (ids.length && failedTraces * 2 > ids.length) {
    throw new Error(`${failedTraces} of ${ids.length} traces couldn't be read from Astropods. The last error: ${lastFailure}`);
  }
  const traces = tracesFromItems(items);
  const result: PullResult = { traces, detected: null, enrichedSteps: 0, failedSteps: 0, failedTraces };
  if (!traces.length) return result;

  const fetchStep = async (observation: Observation): Promise<Record<string, unknown> | null> => {
    try {
      return await client.getObservation(deploymentId, observation.id);
    } catch (error) {
      if (isAuthError(error)) throw error;
      result.failedSteps += 1;
      return null;
    }
  };

  const steps = toolStepsToEnrich(traces);
  let enriched = 0;
  await mapLimit(steps, DETAIL_CONCURRENCY, async (observation) => {
    const full = await fetchStep(observation);
    if (full) {
      if (full.input !== undefined) observation.input = full.input;
      if (full.output !== undefined) observation.output = full.output;
      result.enrichedSteps += 1;
    }
    enriched += 1;
    if (enriched % 20 === 0 || enriched === steps.length) options.onProgress?.(`Read ${enriched} of ${steps.length} tool steps`);
  });

  options.onProgress?.("Detecting the agent's prompt and tools");
  for (const { trace, observation } of contextCandidates(traces)) {
    const full = await fetchStep(observation);
    const found = full && extractContext(full);
    if (found) {
      result.detected = { ...found, traceId: trace.id, observationId: observation.id, detectedAt: new Date().toISOString() };
      break;
    }
  }
  return result;
}

/** Tool steps of flagged traces first, then the rest, errors first within each trace. */
function toolStepsToEnrich(traces: Trace[]): Observation[] {
  const flagCount = new Map(flagTraces(traces).map((f) => [f.traceId, f.flags.length]));
  const ordered = [...traces].sort(
    (a, b) => (flagCount.get(b.id) ?? 0) - (flagCount.get(a.id) ?? 0) || (b.timestamp ?? "").localeCompare(a.timestamp ?? ""),
  );
  return ordered.slice(0, ENRICHED_TRACES).flatMap((trace) =>
    trace.observations
      .filter((o) => o.type.toLowerCase() === "tool" && o.id)
      .sort((a, b) => Number(b.level === "ERROR") - Number(a.level === "ERROR"))
      .slice(0, TOOL_STEPS_PER_TRACE),
  );
}

/** Model calls from the newest traces, then agent steps, as places a system prompt appears. */
function contextCandidates(traces: Trace[]): { trace: Trace; observation: Observation }[] {
  const newest = [...traces].sort((a, b) => (b.timestamp ?? "").localeCompare(a.timestamp ?? "")).slice(0, CONTEXT_CANDIDATES);
  const rank = (o: Observation) => {
    const type = o.type.toLowerCase();
    if (type === "generation") return 0;
    if (/model_generation|llm|chat/i.test(o.name)) return 1;
    if (type === "agent") return 2;
    return 3;
  };
  return newest
    .flatMap((trace) => trace.observations.filter((o) => o.id && rank(o) < 3).map((observation) => ({ trace, observation })))
    .sort((a, b) => rank(a.observation) - rank(b.observation))
    .slice(0, CONTEXT_CANDIDATES);
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}
