// Detects a target agent's system prompt and tool definitions from one of its
// observations: a model call's input, or an agent step's instructions.
// Instrumentation libraries shape these differently, so this reads the common
// shapes and ignores the rest.

import type { ToolDefinition } from "./types.ts";

export interface DetectedContext {
  systemPrompt: string;
  tools: ToolDefinition[];
  traceId: string;
  observationId: string;
  detectedAt: string;
}

export interface ObservationPayload {
  input?: unknown;
  output?: unknown;
  metadata?: unknown;
  model_parameters?: unknown;
}

const MAX_DEPTH = 6;
const MAX_TOOLS = 60;

export function extractContext(
  observation: ObservationPayload,
): Pick<DetectedContext, "systemPrompt" | "tools"> | null {
  const sources = [observation.input, observation.metadata, observation.model_parameters];
  const systemPrompt = sources.map(findSystemPrompt).find(Boolean) ?? "";
  const tools = dedupeTools(sources.flatMap((s) => findTools(s, 0))).slice(0, MAX_TOOLS);
  if (!systemPrompt && !tools.length) return null;
  return { systemPrompt, tools };
}

/** The context as text for the analysis prompt. */
export function formatContext(context: Pick<DetectedContext, "systemPrompt" | "tools">): string {
  const parts: string[] = [];
  if (context.systemPrompt) parts.push(`SYSTEM PROMPT\n${context.systemPrompt}`);
  if (context.tools.length) {
    parts.push(`TOOLS\n${context.tools.map((t) => `- ${t.name}: ${t.description || "(no description)"}`).join("\n")}`);
  }
  return parts.join("\n\n");
}

function findSystemPrompt(value: unknown, depth = 0): string {
  if (depth > MAX_DEPTH || value === null || value === undefined) return "";
  if (typeof value === "string") return looksLikeJson(value) ? findSystemPrompt(parseJson(value), depth + 1) : "";
  if (Array.isArray(value)) {
    const system = value
      .filter((m) => isRecord(m) && (m.role === "system" || m.role === "developer"))
      .map((m) => messageText(m as Record<string, unknown>))
      .filter(Boolean);
    if (system.length) return system.join("\n\n");
    for (const item of value) {
      const found = findSystemPrompt(item, depth + 1);
      if (found) return found;
    }
    return "";
  }
  if (!isRecord(value)) return "";
  for (const key of ["system", "systemPrompt", "system_prompt", "instructions"]) {
    const v = value[key];
    if (typeof v === "string" && v.trim().length > 20) return v.trim();
    if (Array.isArray(v)) {
      const text = v.map((p) => (typeof p === "string" ? p : messageText(p))).filter(Boolean).join("\n\n");
      if (text.trim()) return text.trim();
    }
  }
  const preferred = ["messages", "prompt", "input", "gen_ai.input.messages", "gen_ai.prompt", "request"];
  for (const key of preferred) {
    const found = findSystemPrompt(value[key], depth + 1);
    if (found) return found;
  }
  for (const [key, v] of Object.entries(value)) {
    if (preferred.includes(key) || !(isRecord(v) || Array.isArray(v))) continue;
    const found = findSystemPrompt(v, depth + 1);
    if (found) return found;
  }
  return "";
}

function messageText(message: unknown): string {
  if (!isRecord(message)) return typeof message === "string" ? message : "";
  const content = message.content ?? message.parts ?? message.text;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : isRecord(p) ? String(p.text ?? p.content ?? "") : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return "";
}

function findTools(value: unknown, depth: number): ToolDefinition[] {
  if (depth > MAX_DEPTH || value === null || value === undefined) return [];
  if (typeof value === "string") return looksLikeJson(value) ? findTools(parseJson(value), depth + 1) : [];
  if (Array.isArray(value)) {
    const asTools = value.map(toolDefinition).filter((t): t is ToolDefinition => t !== null);
    if (asTools.length && asTools.length === value.length) return asTools;
    return value.flatMap((v) => findTools(v, depth + 1));
  }
  if (!isRecord(value)) return [];
  const found: ToolDefinition[] = [];
  for (const key of ["tools", "toolDefinitions", "tool_definitions", "functions", "gen_ai.tool.definitions"]) {
    const v = value[key];
    if (Array.isArray(v)) found.push(...v.map(toolDefinition).filter((t): t is ToolDefinition => t !== null));
    else if (isRecord(v)) {
      // A map of tool name to definition, as some SDKs send.
      for (const [name, def] of Object.entries(v)) {
        const t = toolDefinition(isRecord(def) ? { name, ...def } : { name });
        if (t) found.push(t);
      }
    } else if (typeof v === "string") found.push(...findTools(v, depth + 1));
  }
  if (found.length) return found;
  for (const v of Object.values(value)) {
    if (isRecord(v) || Array.isArray(v)) found.push(...findTools(v, depth + 1));
  }
  return found;
}

function toolDefinition(value: unknown): ToolDefinition | null {
  if (!isRecord(value)) return null;
  const fn = isRecord(value.function) ? value.function : value;
  const name = fn.name ?? value.toolName ?? value.id;
  if (typeof name !== "string" || !name) return null;
  if (!("description" in fn) && !("parameters" in fn) && !("inputSchema" in fn) && !("input_schema" in fn) && value.type !== "function") {
    return null;
  }
  // The security check's tool-labelling rules read the schema's property names.
  const schema = fn.parameters ?? fn.inputSchema ?? fn.input_schema ?? value.parameters ?? value.inputSchema ?? value.input_schema;
  const tool: ToolDefinition = { name, description: typeof fn.description === "string" ? fn.description.trim() : "" };
  if (schema !== undefined) tool.schema = schema;
  return tool;
}

export function dedupeTools(tools: ToolDefinition[]) {
  const byName = new Map<string, ToolDefinition>();
  for (const t of tools) {
    const existing = byName.get(t.name);
    if (!existing) byName.set(t.name, t);
    else byName.set(t.name, { name: t.name, description: existing.description || t.description, schema: existing.schema ?? t.schema });
  }
  return [...byName.values()];
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function looksLikeJson(text: string): boolean {
  const t = text.trim();
  return (t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
