import { randomBytes } from "node:crypto";

// A small OTLP/HTTP (JSON) span exporter, so the sentinel's own runs show up
// in Astropods' Traces like any agent's, and it can analyze itself. The
// platform's collector tags each span with the deployment and forwards it to
// Langfuse; the langfuse.* attributes set the observation type, input,
// output, and level there.

type AttrValue = string | number | boolean;

const CONTENT_CHARS = 4000;
const FLUSH_MS = 5000;
const MAX_BATCH = 100;

export type ObservationType = "span" | "generation" | "tool";

export class Span {
  readonly spanId = randomBytes(8).toString("hex");
  private readonly attributes = new Map<string, AttrValue>();
  private readonly start = nowNanos();
  private status: { code: number; message?: string } = { code: 0 };
  private ended = false;

  constructor(
    private readonly tracer: Tracer,
    readonly name: string,
    readonly traceId: string,
    readonly parentSpanId: string | undefined,
    type: ObservationType,
  ) {
    this.set("langfuse.observation.type", type);
  }

  set(key: string, value: AttrValue | undefined): this {
    if (value !== undefined) this.attributes.set(key, value);
    return this;
  }

  input(value: unknown): this {
    return this.content("input", value);
  }

  output(value: unknown): this {
    return this.content("output", value);
  }

  /** A root span's input and output are also the trace's, which Traces and evaluators read. */
  private content(kind: "input" | "output", value: unknown): this {
    if (!this.tracer.captureContent) return this;
    const text = content(value);
    this.set(`langfuse.observation.${kind}`, text);
    if (!this.parentSpanId) this.set(`langfuse.trace.${kind}`, text);
    return this;
  }

  warn(message: string): this {
    return this.set("langfuse.observation.level", "WARNING").set("langfuse.observation.status_message", message);
  }

  error(error: unknown): this {
    const message = error instanceof Error ? error.message : String(error);
    this.status = { code: 2, message: message.slice(0, 500) };
    return this.set("langfuse.observation.level", "ERROR").set("langfuse.observation.status_message", message.slice(0, 500));
  }

  child(name: string, type: ObservationType = "span"): Span {
    return new Span(this.tracer, name, this.traceId, this.spanId, type);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.tracer.record({
      traceId: this.traceId,
      spanId: this.spanId,
      parentSpanId: this.parentSpanId,
      name: this.name,
      kind: 1,
      startTimeUnixNano: this.start,
      endTimeUnixNano: nowNanos(),
      attributes: [...this.attributes].map(([key, value]) => ({ key, value: anyValue(value) })),
      status: this.status,
    });
  }
}

export class Tracer {
  private buffer: unknown[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly endpoint: string | null,
    private readonly serviceName: string,
    readonly captureContent: boolean,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly resource: Record<string, string> = {},
  ) {}

  get enabled(): boolean {
    return this.endpoint !== null;
  }

  /** Starts a new trace. Root input and output also become the trace's input and output. */
  startTrace(name: string, attributes: Record<string, AttrValue | undefined> = {}): Span {
    const span = new Span(this, name, randomBytes(16).toString("hex"), undefined, "span");
    span.set("langfuse.trace.name", name);
    for (const [key, value] of Object.entries(attributes)) span.set(key, value);
    return span;
  }

  record(span: unknown): void {
    if (!this.endpoint) return;
    this.buffer.push(span);
    if (this.buffer.length >= MAX_BATCH) void this.flush();
    else this.timer ??= setTimeout(() => void this.flush(), FLUSH_MS);
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.endpoint || !this.buffer.length) return;
    const spans = this.buffer;
    this.buffer = [];
    try {
      const response = await this.fetchImpl(`${this.endpoint}/v1/traces`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          resourceSpans: [{
            resource: {
              attributes: Object.entries({ "service.name": this.serviceName, ...this.resource }).map(([key, value]) => ({ key, value: { stringValue: value } })),
            },
            scopeSpans: [{ scope: { name: "sentinel" }, spans }],
          }],
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) console.error(`[telemetry] export failed: HTTP ${response.status}`);
    } catch (error) {
      console.error("[telemetry] export failed:", error instanceof Error ? error.message : error);
    }
  }
}

export function tracerFromEnv(env: Record<string, string | undefined> = process.env, resource: Record<string, string> = {}): Tracer {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\/+$/, "") || null;
  return new Tracer(endpoint, "sentinel", env.TRACE_CONTENT !== "false", fetch, resource);
}

/** A no-op span for code paths that run without tracing. */
export const noopTracer = new Tracer(null, "sentinel", false);

function content(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > CONTENT_CHARS ? `${text.slice(0, CONTENT_CHARS)}… [${text.length - CONTENT_CHARS} more chars]` : text;
}

function anyValue(value: AttrValue) {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  return { stringValue: value };
}

function nowNanos(): string {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}
