import Anthropic from "@anthropic-ai/sdk";
import type { Span } from "./telemetry.ts";
import type { Usage } from "./types.ts";

export interface LlmConfig {
  /** "anthropic" calls Anthropic's API with the official SDK; otherwise an OpenAI-compatible API at baseUrl. */
  provider?: "openai-compatible" | "anthropic";
  baseUrl: string;
  apiKey: string;
  model: string;
}

const CALL_TIMEOUT_MS = 180_000;

/**
 * LLM_* variables (an OpenAI-compatible API) are for local development.
 * (Survival factory) Otherwise the AI Gateway, as injected by a `provider: gateway` model entry, whenever the
 * deployment has one. ANTHROPIC_API_KEY calls Anthropic directly when there is no gateway, or with
 * MODEL_VIA=anthropic: a redeploy keeps variables the deploy file no longer names, so a key left over from an
 * earlier deploy must not win over the gateway.
 */
export function llmConfigFromEnv(env: Record<string, string | undefined> = process.env): LlmConfig | null {
  const direct = env.ANTHROPIC_API_KEY && !env.LLM_BASE_URL ? { provider: "anthropic" as const, baseUrl: "", apiKey: env.ANTHROPIC_API_KEY, model: env.LLM_MODEL ?? "claude-opus-5-5" } : null;
  if (direct && env.MODEL_VIA === "anthropic") return direct;
  // (Survival factory) The AI Gateway's Anthropic-native endpoint, with the same SDK: current Claude models reject
  // the OpenAI-compatible path's temperature. The gateway names Claude models "bedrock/<model>".
  if (!env.LLM_BASE_URL && env.ASTRO_GATEWAY_URL && env.ASTRO_GATEWAY_API_KEY) {
    const model = env.LLM_MODEL ?? env.MODEL_DEFAULT ?? "claude-opus-5-5";
    return {
      provider: "anthropic",
      baseUrl: `${env.ASTRO_GATEWAY_URL.replace(/\/+$/, "")}/anthropic`,
      apiKey: env.ASTRO_GATEWAY_API_KEY,
      model: model.startsWith("bedrock/") ? model : `bedrock/${model}`,
    };
  }
  if (direct) return direct;
  const gateway = env.ASTRO_GATEWAY_URL ? `${env.ASTRO_GATEWAY_URL.replace(/\/+$/, "")}/v1` : undefined;
  const baseUrl = env.LLM_BASE_URL ?? gateway;
  const apiKey = env.LLM_API_KEY ?? env.ASTRO_GATEWAY_API_KEY;
  if (!baseUrl || !apiKey) return null;
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey,
    model: env.LLM_MODEL ?? env.MODEL_DEFAULT ?? "claude-sonnet-4-6",
  };
}

const MAX_REPLY_TOKENS = 16_000;
const SHORTER_REPLY =
  "An earlier reply to this ran past the length limit and was cut off. Reply with the same JSON schema, but shorter: fewer items, and one or two sentences in each text field.";

/** The provider stopped the reply at its token cap, so the reply is incomplete. */
export class TruncatedReplyError extends Error {
  constructor(
    readonly maxTokens: number,
    readonly step?: string,
  ) {
    super(`The model's reply${step ? ` for ${step}` : ""} was cut off at ${maxTokens} tokens.`);
    this.name = "TruncatedReplyError";
  }
}

export async function chatJSON<T>(
  cfg: LlmConfig,
  system: string,
  user: string,
  usage: Usage,
  maxTokens = 4096,
  trace?: { parent: Span; name: string },
): Promise<T> {
  const span = trace?.parent.child(trace.name, "generation");
  const before = { ...usage };
  span?.set("gen_ai.request.model", cfg.model).set("gen_ai.request.max_tokens", maxTokens).input(user);
  const step = trace?.name;
  let cap = maxTokens;
  let messages = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
  try {
    let first: string;
    try {
      first = await complete(cfg, messages, usage, cap, step);
    } catch (error) {
      if (!(error instanceof TruncatedReplyError)) throw error;
      cap = Math.max(maxTokens, Math.min(maxTokens * 2, MAX_REPLY_TOKENS));
      span
        ?.set("sentinel.truncated_retry", true)
        .set("gen_ai.request.max_tokens", cap)
        .warn(`The first reply was cut off at ${maxTokens} tokens, so the call was retried for a shorter reply.`);
      messages = [messages[0]!, { role: "user", content: `${user}\n\n${SHORTER_REPLY}` }];
      first = await complete(cfg, messages, usage, cap, step);
    }
    try {
      const parsed = extractJson(first) as T;
      span?.output(first);
      return parsed;
    } catch {
      span?.set("sentinel.json_retry", true).warn("The first reply was not valid JSON, so the call was retried.");
      const retry = await complete(
        cfg,
        [
          ...messages,
          { role: "assistant", content: first },
          { role: "user", content: "That reply was not valid JSON. Reply again with only the JSON object." },
        ],
        usage,
        cap,
        step,
      );
      span?.output(retry);
      return extractJson(retry) as T;
    }
  } catch (error) {
    span?.error(error);
    throw error;
  } finally {
    span
      ?.set("gen_ai.usage.input_tokens", usage.promptTokens - before.promptTokens)
      .set("gen_ai.usage.output_tokens", usage.completionTokens - before.completionTokens)
      .end();
  }
}

async function complete(
  cfg: LlmConfig,
  messages: { role: string; content: string }[],
  usage: Usage,
  maxTokens: number,
  step?: string,
): Promise<string> {
  if (cfg.provider === "anthropic") return completeAnthropic(cfg, messages, usage, maxTokens, step);
  const response = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({ model: cfg.model, messages, max_tokens: maxTokens, temperature: 0.2 }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Model call failed: HTTP ${response.status} ${body.slice(0, 300)}`);
  }
  const data = (await response.json()) as any;
  usage.calls += 1;
  usage.promptTokens += data.usage?.prompt_tokens ?? 0;
  usage.completionTokens += data.usage?.completion_tokens ?? 0;
  const choice = data.choices?.[0];
  if (choice?.finish_reason === "length") throw new TruncatedReplyError(maxTokens, step);
  const content = choice?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("Model returned an empty reply.");
  return content;
}

const anthropicClients = new Map<string, Anthropic>();

/**
 * (Survival factory) The same call through Anthropic's Messages API. Streamed, because replies can run to
 * 16k tokens. No temperature: current models reject sampling parameters. No thinking: the token caps
 * above were set for replies without it.
 */
async function completeAnthropic(
  cfg: LlmConfig,
  messages: { role: string; content: string }[],
  usage: Usage,
  maxTokens: number,
  step?: string,
): Promise<string> {
  let client = anthropicClients.get(cfg.apiKey);
  if (!client) anthropicClients.set(cfg.apiKey, (client = new Anthropic({ apiKey: cfg.apiKey, timeout: CALL_TIMEOUT_MS, ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}) })));
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const turns = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({ role: m.role === "assistant" ? ("assistant" as const) : ("user" as const), content: m.content }));
  let message;
  try {
    message = await client.messages.stream({ model: cfg.model, max_tokens: maxTokens, ...(system ? { system } : {}), messages: turns }).finalMessage();
  } catch (error) {
    const status = error instanceof Anthropic.APIError ? ` HTTP ${error.status}` : "";
    throw new Error(`Model call failed:${status} ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`);
  }
  usage.calls += 1;
  usage.promptTokens += message.usage.input_tokens + (message.usage.cache_read_input_tokens ?? 0) + (message.usage.cache_creation_input_tokens ?? 0);
  usage.completionTokens += message.usage.output_tokens;
  if (message.stop_reason === "max_tokens") throw new TruncatedReplyError(maxTokens, step);
  if (message.stop_reason === "refusal") throw new Error("The model declined to answer.");
  const content = message.content
    .filter((b) => b.type === "text")
    .map((b) => (b as { text: string }).text)
    .join("");
  if (!content.trim()) throw new Error("Model returned an empty reply.");
  return content;
}

export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced?.[1] ?? text;
  const start = body.search(/[{[]/);
  const end = Math.max(body.lastIndexOf("}"), body.lastIndexOf("]"));
  if (start < 0 || end < start) throw new Error("No JSON found in the model reply.");
  return JSON.parse(body.slice(start, end + 1));
}
