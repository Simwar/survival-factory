import type { DeploymentUsageResponse, InsightsResponse } from "./cost.ts";
import type { EvaluatorOverview } from "./evaluators.ts";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The API refused the token. Retrying or reading further with it cannot succeed. */
export function isAuthError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

const REQUEST_TIMEOUT_MS = 60_000;
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_RETRY_AFTER_MS = 30_000;

/** Waits before each retry of a failed API read; one entry per retry. */
export interface RetryPolicy {
  delaysMs: number[];
  sleep: (ms: number) => Promise<void>;
}

export const DEFAULT_RETRY: RetryPolicy = {
  delaysMs: [2_000, 6_000, 18_000],
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Whether a failed API read is worth another attempt: a timeout, a dropped connection, or a 408, 429 or 5xx. */
export function isRetryable(error: unknown): boolean {
  if (error instanceof ApiError) return RETRYABLE_STATUSES.has(error.status);
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError" || error instanceof TypeError);
}

export class AstropodsClient {
  readonly apiUrl: string;

  /** A client that sends one fixed bearer token. It never refreshes, so a 401 is final. */
  constructor(
    apiUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly retry: RetryPolicy = DEFAULT_RETRY,
  ) {
    this.apiUrl = apiUrl.replace(/\/+$/, "");
  }

  async getDeployment(id: string): Promise<DeploymentSummary> {
    const body = await this.request<{ deployment?: DeploymentSummary }>(`/deployments/${encodeURIComponent(id)}`);
    if (!body.deployment) throw new Error("The deployment response had no deployment.");
    return body.deployment;
  }

  async listTraces(id: string, params: { start?: string; end?: string; limit: number; offset: number }): Promise<TraceList> {
    const q = new URLSearchParams({ limit: String(params.limit), offset: String(params.offset) });
    if (params.start) q.set("start_time", params.start);
    if (params.end) q.set("end_time", params.end);
    return this.request<TraceList>(`/deployments/${encodeURIComponent(id)}/observability/traces?${q}`);
  }

  async getTrace(id: string, traceId: string): Promise<Record<string, unknown>> {
    return this.request(`/deployments/${encodeURIComponent(id)}/observability/traces/${encodeURIComponent(traceId)}`);
  }

  /** One observation with its full input, output, metadata, and model parameters. */
  async getObservation(id: string, observationId: string): Promise<Record<string, unknown>> {
    return this.request(
      `/deployments/${encodeURIComponent(id)}/observability/observations/${encodeURIComponent(observationId)}`,
    );
  }

  /** The agent's active evaluators, with value counts for the window (at most 91 days). */
  async getEvaluationOverview(id: string, start: string, end: string): Promise<EvaluatorOverview[]> {
    const endMs = Date.parse(end);
    const startMs = Math.min(Math.max(Date.parse(start), endMs - 90 * 86400_000), endMs - 60_000);
    const rfc3339 = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
    const query = new URLSearchParams({ start_time: rfc3339(startMs), end_time: rfc3339(endMs) });
    const body = await this.request<{ evaluators?: EvaluatorOverview[] }>(
      `/deployments/${encodeURIComponent(id)}/evaluations/overview?${query}`,
    );
    return body.evaluators ?? [];
  }

  /** The deployment's last 30 days of requests, tokens and spend. */
  async getUsage(id: string): Promise<DeploymentUsageResponse> {
    return this.request<DeploymentUsageResponse>(`/deployments/${encodeURIComponent(id)}/usage`);
  }

  /** The deployment's daily insights rollup: requests, spend, and input and output tokens. */
  async getInsights(id: string, days = 30): Promise<InsightsResponse> {
    return this.request<InsightsResponse>(`/deployments/${encodeURIComponent(id)}/insights?days=${days}`);
  }

  /** A trace's evaluation, or null when it has none. */
  async getTraceEvaluation(id: string, traceId: string): Promise<unknown | null> {
    try {
      const body = await this.request<{ evaluation?: unknown }>(
        `/deployments/${encodeURIComponent(id)}/trace-evaluations/${encodeURIComponent(traceId)}`,
      );
      return body.evaluation ?? null;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** This companion's earlier runs, newest first, each with the state it saved. */
  async listCompanionRuns(limit: number): Promise<CompanionRun[]> {
    const body = await this.request<{ runs?: CompanionRun[] }>(`/companion/runs?limit=${limit}`);
    return body.runs ?? [];
  }

  /** Records a companion run. Retried like a read, so a dropped connection can record it twice. */
  async postCompanionRun(report: CompanionReport): Promise<{ id: string }> {
    const token = this.token;
    for (let attempt = 0; ; attempt++) {
      let retryAfterMs: number | undefined;
      try {
        const response = await this.fetchImpl(`${this.apiUrl}/companion/runs`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(report),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (response.ok) return (await response.json()) as { id: string };
        retryAfterMs = retryAfter(response.headers.get("retry-after"));
        const text = await response.text().catch(() => "");
        throw new ApiError(response.status, `POST /companion/runs answered ${response.status}${errorDetail(text)}`);
      } catch (error) {
        const delay = this.retry.delaysMs[attempt];
        if (delay === undefined || !isRetryable(error)) {
          if (attempt > 0 && error instanceof Error) error.message += ` (after ${attempt + 1} attempts)`;
          throw error;
        }
        await this.retry.sleep(Math.min(retryAfterMs ?? delay, MAX_RETRY_AFTER_MS));
      }
    }
  }

  private request<T>(path: string): Promise<T> {
    return this.getJson<T>(path, this.token);
  }

  /** One API read, retried on timeouts, dropped connections, 408, 429 and 5xx. */
  private async getJson<T>(path: string, accessToken: string): Promise<T> {
    const route = path.split("?")[0];
    for (let attempt = 0; ; attempt++) {
      let retryAfterMs: number | undefined;
      try {
        const response = await this.fetchImpl(`${this.apiUrl}${path}`, {
          headers: { authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (response.ok) return (await response.json()) as T;
        retryAfterMs = retryAfter(response.headers.get("retry-after"));
        const text = await response.text().catch(() => "");
        throw new ApiError(response.status, `GET ${route} answered ${response.status}${errorDetail(text)}`);
      } catch (error) {
        const delay = this.retry.delaysMs[attempt];
        if (delay === undefined || !isRetryable(error)) {
          if (attempt > 0 && error instanceof Error) error.message += ` (after ${attempt + 1} attempts)`;
          throw error;
        }
        await this.retry.sleep(Math.min(retryAfterMs ?? delay + Math.random() * delay * 0.25, MAX_RETRY_AFTER_MS));
      }
    }
  }

}

export interface DeploymentSummary {
  id: string;
  build_id?: string;
  name?: string;
  display_name?: string;
  status?: string;
  environment_name?: string;
}

export interface CompanionFinding {
  title: string;
  severity: "fail" | "warn" | "info";
  why: string;
  traces?: string[];
  prompt?: string;
  /** Stable across runs for the same issue, at most 200 bytes. Required when `action` is set. */
  fingerprint?: string;
  action?: FindingAction;
}

export type FindingAction =
  | { type: "code_change" }
  | { type: "evaluator"; payload: { key: string; yaml?: string } }
  | { type: "policy"; payload: { document: Record<string, unknown> } }
  | { type: "decision"; payload: { question: string; options: string[] } };

export interface CompanionReport {
  companion?: string;
  status: "done" | "failed" | "skipped";
  started_at: string;
  finished_at: string;
  summary: string;
  score?: { value: number; grade: string };
  findings: CompanionFinding[];
  /** Fingerprints of earlier findings confirmed resolved. Never also in `findings`. */
  resolved?: string[];
  notes?: string[];
  error?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; usd?: number };
  state?: unknown;
}

export interface CompanionRun extends Partial<CompanionReport> {
  id?: string;
}

export interface TraceList {
  traces?: { trace_id: string; timestamp?: string }[];
  total?: number;
}

/** Plain wording for a read that failed after its retries; null when the message is not one. */
export function describeUnavailable(message: string): string | null {
  const status = message.match(/answered (408|429|5\d\d)/)?.[1];
  const timedOut = /timed? ?out|TimeoutError/i.test(message);
  if (!status && !timedOut) return null;
  const attempts = message.match(/after (\d+) attempts/)?.[1];
  const what = message.includes("/observability/") ? "the traces" : "its data";
  const detail = [status ? `HTTP ${status}` : "no answer in time", attempts ? `${attempts} tries` : null].filter(Boolean).join(", ");
  const partial = message.match(/^(\d+ of \d+ traces couldn't be read from Astropods)\./)?.[1];
  return `${partial ?? `Astropods didn't return ${what}`} (${detail}). This is usually temporary.`;
}

function retryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** A short reason from an error body. HTML error pages from a gateway carry none worth showing. */
function errorDetail(text: string): string {
  const trimmed = text.trim();
  if (!trimmed || /^<(!doctype|html)/i.test(trimmed)) return "";
  try {
    const body = JSON.parse(trimmed) as { error?: unknown; message?: unknown };
    const reason = body.error ?? body.message;
    if (typeof reason === "string" && reason) return `: ${reason.slice(0, 200)}`;
  } catch {}
  return `: ${trimmed.replace(/\s+/g, " ").slice(0, 200)}`;
}
