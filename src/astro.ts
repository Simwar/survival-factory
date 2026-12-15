// Read-only access to the Astropods API with the factory's machine app (client credentials, deployment:read).
const TOKEN_URL = process.env.ASTRO_TOKEN_URL || "https://login.astropods.com/oauth2/token";
export const API_URL = (process.env.ASTRO_PUBLIC_API_URL || "https://astropods.com/api/v1").replace(/\/+$/, "");

let cached: { token: string; expiresAt: number } | null = null;

async function token(force = false): Promise<string> {
  if (!force && cached && Date.now() < cached.expiresAt) return cached.token;
  const clientId = process.env.ASTRO_CLIENT_ID;
  const clientSecret = process.env.ASTRO_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error("ASTRO_CLIENT_ID and ASTRO_CLIENT_SECRET are not set");
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`token request answered ${res.status}`);
  const body = (await res.json()) as { access_token: string; expires_in?: number };
  cached = { token: body.access_token, expiresAt: Date.now() + Math.max(60, (body.expires_in ?? 300) - 60) * 1000 };
  return cached.token;
}

/** A machine-app access token. `fresh` fetches a new one, for a caller that holds it for minutes. */
export const accessToken = (fresh = false) => token(fresh);

async function get<T>(path: string): Promise<T> {
  for (const force of [false, true]) {
    const res = await fetch(`${API_URL}${path}`, {
      headers: { Authorization: `Bearer ${await token(force)}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401 && !force) continue; // expired or revoked: one fresh token, then give up
    if (!res.ok) throw new Error(`GET ${path} answered ${res.status}`);
    return (await res.json()) as T;
  }
  throw new Error(`GET ${path} answered 401`);
}

export interface ExternalUrl {
  name: string;
  url: string;
  type: string;
  ready: boolean;
}

export interface Deployment {
  id: string;
  name?: string;
  display_name?: string;
  status?: { value?: string; reason?: string; details?: string } | string;
  build_id?: string;
  external_urls?: ExternalUrl[];
  [key: string]: unknown;
}

export interface TraceItem {
  trace_id: string;
  name: string;
  status: string;
  latency_ms: number;
  total_cost: number;
  timestamp: string;
}

/** The last 30 days, one entry per day in each series. */
export interface Usage {
  total_traces: number;
  last_trace_at?: string;
  request_series?: number[];
  token_series?: number[];
  cost_series?: number[];
  cost_usd: number;
  compute_cu_hours?: number;
  compute_cost_usd?: number;
  models?: { model: string; cost_usd: number }[];
}

const enc = encodeURIComponent;

export async function deployment(id: string): Promise<Deployment> {
  const body = await get<{ deployment?: Deployment } & Deployment>(`/deployments/${enc(id)}`);
  return body.deployment ?? body;
}

/** Traces since `start`, newest first, up to `max`. The list's `status` is always "ok": name the outcome instead. */
export async function traces(id: string, start: Date, max = 1000): Promise<TraceItem[]> {
  const out: TraceItem[] = [];
  const limit = 100;
  for (let offset = 0; offset < max; offset += limit) {
    const q = new URLSearchParams({ start_time: start.toISOString(), limit: String(limit), offset: String(offset) });
    const page = await get<{ traces?: TraceItem[]; total?: number }>(`/deployments/${enc(id)}/observability/traces?${q}`);
    const items = page.traces ?? [];
    out.push(...items);
    if (items.length < limit) break;
  }
  return out;
}

/** How many traces the deployment recorded since `start`: one request, no pages. */
export async function traceCount(id: string, start: Date): Promise<number> {
  const q = new URLSearchParams({ start_time: start.toISOString(), limit: "1" });
  const page = await get<{ total?: number }>(`/deployments/${enc(id)}/observability/traces?${q}`);
  return page.total ?? 0;
}

export async function usage(id: string): Promise<Usage> {
  return get<Usage>(`/deployments/${enc(id)}/usage`);
}
