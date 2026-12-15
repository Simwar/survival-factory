import { createHash } from "node:crypto";
import { type AstropodsClient, type CompanionFinding, type DeploymentSummary, describeUnavailable } from "./astropods.ts";
import type { LlmConfig } from "./llm.ts";
import type { Span } from "./telemetry.ts";
import type { Usage } from "./types.ts";

export type Env = Record<string, string | undefined>;

export const CHECK_NAMES = ["security", "coverage", "improvement"] as const;
export type CheckName = (typeof CHECK_NAMES)[number];

export const MAX_FINDINGS = 100;
export const MAX_FINDING_TRACES = 50;
export const MAX_FINGERPRINT_BYTES = 200;
export const MAX_PAYLOAD_BYTES = 6 * 1024;

export interface CheckContext {
  env: Env;
  client: AstropodsClient;
  deploymentId: string;
  /** The agent's display name, or its deployment ID when the name couldn't be read. */
  deploymentName: string;
  deployment?: DeploymentSummary;
  llm: LlmConfig | null;
  /** The end of this run's window, shared by every check. */
  end: string;
  root: Span;
}

/** A report finding plus what the run uses to summarize and merge it. `label` and `tools` never reach the API. */
export interface SentinelFinding extends CompanionFinding {
  label?: string;
  /** The tools the finding is about, when the check knows them from its own data rather than from text. */
  tools?: string[];
}

export interface CheckOutcome<S> {
  status: "done" | "skipped";
  /** The check's own one-sentence verdict. */
  summary: string;
  /** Traces the check read. */
  traces: number;
  findings: SentinelFinding[];
  notes: string[];
  usage: Usage;
  score?: { value: number; grade: string };
  /** The agent's tool names as this check saw them. */
  tools?: string[];
  state: S;
  /** What this run shows about earlier findings. Absent means it can resolve none. */
  resolution?: Resolution;
}

/**
 * `window`: the check re-read its lookback window, so a finding missing from a
 * complete read is resolved, except fingerprints it couldn't judge this run
 * (an `uncertain` entry also covers fingerprints that extend it with `:`).
 * `ledger`: the check's issue ledger resolves issues explicitly.
 */
export type Resolution =
  | { kind: "window"; complete: boolean; uncertain: string[]; untracked: string[] }
  | { kind: "ledger"; resolved: string[]; stillResolved: string[] };

export interface Check<S = unknown> {
  name: CheckName;
  /** Reads this check's saved state, or undefined when it has none in a format it knows. */
  stateOf(raw: unknown): S | undefined;
  /** Bumped when the check's fingerprints change shape, so resolution state saved under the old shape is dropped. Defaults to 1. */
  fingerprintVersion?: number;
  run(ctx: CheckContext, state: S | undefined): Promise<CheckOutcome<S>>;
  trimState(state: S, maxBytes: number): S;
}

/** `<check>:<part>:<part>`, hashed past the API's 200-byte limit. */
export function fingerprint(check: CheckName, ...parts: string[]): string {
  const full = [check, ...parts].join(":");
  if (Buffer.byteLength(full) <= MAX_FINGERPRINT_BYTES) return full;
  const hash = createHash("sha256").update(full).digest("hex").slice(0, 16);
  let head = full.slice(0, MAX_FINGERPRINT_BYTES - hash.length - 1);
  while (Buffer.byteLength(head) > MAX_FINGERPRINT_BYTES - hash.length - 1) head = head.slice(0, -1);
  return `${head}:${hash}`;
}

export function errorMessage(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (/answered 40[13]/.test(message)) return `Astropods refused the companion token: ${message.slice(0, 300)}`;
  return (describeUnavailable(message) ?? message).slice(0, 500);
}

export function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** Lowercase snake_case, for a fingerprint part built from a name. */
export function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64) || "unnamed";
}
