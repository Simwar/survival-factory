// Every vote, overrule, admin action and release as a trace in the factory's Astropods observability, with
// who did it. `langfuse.user.id` is the person's platform user ID (user_…), which Astropods shows as their name.
// Each proposal is one session, so its whole voting history reads together.
import type { Viewer } from "./identity";
import { Tracer } from "./sentinel/vendor/shared/telemetry.ts";

const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\/+$/, "") || null;
const tracer = new Tracer(endpoint, "survival-factory", process.env.TRACE_CONTENT !== "false", fetch, { "astro.component": "factory" });

export interface Action {
  name: string;
  who?: Viewer | null;
  /** The proposal it is about, e.g. "finding:12" or "pr:22": the trace's session. */
  session?: string;
  attributes?: Record<string, string | number | boolean | undefined>;
  input?: unknown;
  output?: unknown;
  error?: unknown;
}

export function record(a: Action): void {
  const span = tracer.startTrace(a.name, {
    "langfuse.user.id": a.who?.id,
    "session.id": a.session,
    "factory.admin": a.who ? a.who.admin : undefined,
    ...a.attributes,
  });
  if (a.input !== undefined) span.input(a.input);
  if (a.output !== undefined) span.output(a.output);
  if (a.error !== undefined) span.error(a.error);
  span.end();
  void tracer.flush();
}
