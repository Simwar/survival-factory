import { traceCost } from "./cost.ts";
import { effectiveEvaluators } from "./signals.ts";
import type { Flag, Observation, Trace } from "./types.ts";

const IO_CHARS = 700;
const OBSERVATION_IO_CHARS = 240;
const TOOL_IO_CHARS = 500;
const MAX_OBSERVATIONS = 24;

/** A compact, model-readable rendering of one trace. */
export function digest(trace: Trace, flags: Flag[] = []): string {
  const lines = [`### Trace ${trace.id}${trace.name ? ` (${trace.name})` : ""}`];
  if (trace.timestamp) lines.push(`time: ${trace.timestamp}`);
  if (trace.latencyMs !== undefined) lines.push(`latency_ms: ${Math.round(trace.latencyMs)}`);
  const c = traceCost(trace);
  const usage = [
    c.tokens ? `${c.tokens} tokens (${c.inputTokens} in, ${c.outputTokens} out) over ${c.modelCalls} model calls` : "",
    c.cost ? `$${c.cost.toFixed(4)}` : "",
  ].filter(Boolean);
  if (usage.length) lines.push(`usage: ${usage.join(", ")}`);
  if (flags.length) lines.push(`flags: ${flags.map((f) => `${f.kind}:${f.key}`).join(", ")}`);
  lines.push(`input: ${clip(trace.input, IO_CHARS)}`);
  lines.push(`output: ${clip(trace.output, IO_CHARS)}`);

  const evaluators = effectiveEvaluators(trace.evaluators);
  if (evaluators.length) {
    lines.push("evaluations:");
    for (const e of evaluators) {
      const why = e.explanation ? ` — ${clip(e.explanation, 200)}` : "";
      lines.push(`  - ${e.key} = ${String(e.value)}${e.source === "human" ? " (human)" : ""}${why}`);
    }
  }
  if (trace.scores.length) {
    lines.push(`scores: ${trace.scores.map((s) => `${s.name}=${s.value}`).join(", ")}`);
  }

  const observations = pickObservations(trace.observations);
  if (observations.length) {
    lines.push(`steps (${observations.length} of ${trace.observations.length}):`);
    for (const o of observations) {
      const status = o.level && o.level !== "DEFAULT" ? ` [${o.level}${o.statusMessage ? `: ${clip(o.statusMessage, 160)}` : ""}]` : "";
      const tokens = o.usage ? ` [${o.usage.input ?? 0} in / ${o.usage.output ?? 0} out tokens]` : "";
      lines.push(`  - ${o.type} ${o.name}${o.model ? ` (${o.model})` : ""}${tokens}${status}`);
      const max = o.type.toLowerCase() === "tool" ? TOOL_IO_CHARS : OBSERVATION_IO_CHARS;
      if (o.input !== undefined && o.input !== null) lines.push(`      in: ${clip(o.input, max)}`);
      if (o.output !== undefined && o.output !== null) lines.push(`      out: ${clip(o.output, max)}`);
    }
  } else if (!trace.detailed) {
    lines.push("steps: not exported (list entry only)");
  }
  return lines.join("\n");
}

function pickObservations(observations: Observation[]): Observation[] {
  if (observations.length <= MAX_OBSERVATIONS) return observations;
  const priority = (o: Observation) => {
    if (o.level === "ERROR" || o.level === "WARNING") return 0;
    const type = o.type.toLowerCase();
    if (type === "tool") return 1;
    if (type === "generation") return 2;
    return 3;
  };
  return [...observations]
    .sort((a, b) => priority(a) - priority(b))
    .slice(0, MAX_OBSERVATIONS)
    .sort((a, b) => (a.startTime ?? "").localeCompare(b.startTime ?? ""));
}

export function clip(value: unknown, max: number): string {
  if (value === undefined || value === null) return "(none)";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}… [${flat.length - max} more chars]` : flat;
}
