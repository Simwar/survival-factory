// The bot's repository on GitHub: findings are issues labeled `finding`, fixes are pull requests.
// A fine-grained token on BOT_REPO with Issues, Pull requests and Contents (read and write).
import { memo } from "./memo";
import { historySince } from "./since";

export const REPO = process.env.BOT_REPO || "Simwar/astro-mindcraft-ce";
/** The release train's staging branches. Their release pull requests are the train's own, never voted on. */
export const RELEASE_PREFIX = "factory/release-";
const API = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, ""); // overridden only to develop locally

export const LABELS = {
  finding: { name: "finding", color: "c5def5", description: "Filed by the sentinel from the bot's traces; the factory votes on it" },
  approved: { name: "approved", color: "0e8a16", description: "Voted 'Build it' in the factory: the coding agent writes the fix" },
  rejected: { name: "rejected", color: "b60205", description: "Rejected in the factory" },
} as const;

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

let tokenExpires: string | null = null;
/** When the fine-grained token expires, as GitHub reports it on each answer, or null if it never does. */
export const tokenExpiry = () => tokenExpires;

export async function gh<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new GitHubError("GITHUB_TOKEN is not set", 0);
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "survival-factory",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  tokenExpires = res.headers.get("github-authentication-token-expiration") ?? tokenExpires;
  if (!res.ok) {
    const detail = await res.json().then((j: { message?: string }) => j.message).catch(() => "");
    const needs = res.headers.get("x-accepted-github-permissions");
    throw new GitHubError(`GitHub ${method} ${path} answered ${res.status}${detail ? `: ${detail}` : ""}${needs ? ` (needs ${needs})` : ""}`, res.status);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

interface RawUser { login: string; type?: string }
interface RawLabel { name: string }
interface RawIssue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  user: RawUser | null;
  labels: (RawLabel | string)[];
  created_at: string;
  pull_request?: unknown;
}
interface RawPull {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  user: RawUser | null;
  draft: boolean;
  created_at: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { sha: string; ref?: string };
  labels: RawLabel[];
  /** OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, FIRST_TIME_CONTRIBUTOR, NONE… */
  author_association?: string;
}

// Who may put a pull request in front of voters: the coding agent's GitHub App, and the repository's
// maintainers. On a public repository anyone can open one, and a Ship it vote merges it into the bot.
const trustedAuthors = () =>
  new Set((process.env.TRUSTED_PR_AUTHORS || "survival-factory-coding-agent[bot]").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
const MAINTAINERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export const trustedPull = (p: { user?: RawUser | null; author_association?: string }) =>
  trustedAuthors().has((p.user?.login ?? "").toLowerCase()) || MAINTAINERS.has(p.author_association ?? "");

export interface Item {
  kind: "finding" | "pr";
  number: number;
  title: string;
  url: string;
  author: string;
  createdAt: string;
  labels: string[];
  /** The first paragraph, as plain text. */
  summary: string;
  /** For a pull request: the issues it closes ("Fixes #12"). */
  fixes?: number[];
  /** For a pull request: clean, unstable (checks failing), dirty (conflicts), blocked, unknown… */
  mergeable?: string;
  mergedAt?: string;
  mergeSha?: string;
  /** For an approved finding: the pull requests that reference it, newest first. */
  linked?: { number: number; url: string; title: string; state: "open" | "draft" | "merged" | "closed" }[];
  /** For a pull request: opened by an app (the coding agent), not a person. */
  byBot?: boolean;
  /** For a pull request: the commit it would merge. A Ship it vote approves this commit. */
  headSha?: string;
}

function summary(body: string | null): string {
  const text = (body ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/^#+ .*$/gm, "") // headings ("## What") are not a summary
    .split(/\n\s*\n/)
    .map((p) => p.replace(/^#+\s*/gm, "").replace(/[*_`>]/g, "").replace(/\s+/g, " ").trim())
    // "Fixes #12" on its own is shown as a flag, not as the summary.
    .find((p) => p.length > 0 && !/^((close[sd]?|fix(e[sd])?|resolve[sd]?)\s+#\d+[\s,.]*)+$/i.test(p));
  return text ? (text.length > 280 ? `${text.slice(0, 277)}…` : text) : "";
}

const fixesOf = (body: string | null) =>
  [...(body ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/gi)].map((m) => Number(m[1]));

const labelNames = (labels: (RawLabel | string)[]) => labels.map((l) => (typeof l === "string" ? l : l.name));

function fromIssue(i: RawIssue): Item {
  return {
    kind: "finding",
    number: i.number,
    title: i.title,
    url: i.html_url,
    author: i.user?.login ?? "",
    createdAt: i.created_at,
    labels: labelNames(i.labels),
    summary: summary(i.body),
  };
}

function fromPull(p: RawPull): Item {
  return {
    kind: "pr",
    number: p.number,
    title: p.title,
    url: p.html_url,
    author: p.user?.login ?? "",
    createdAt: p.created_at,
    labels: labelNames(p.labels),
    summary: summary(p.body),
    fixes: fixesOf(p.body),
    mergedAt: p.merged_at ?? undefined,
    mergeSha: p.merge_commit_sha ?? undefined,
    byBot: p.user?.type === "Bot",
    headSha: p.head?.sha,
  };
}

interface TimelineEvent {
  event: string;
  source?: {
    issue?: {
      number: number;
      title: string;
      html_url: string;
      state: string;
      pull_request?: { merged_at: string | null };
      draft?: boolean;
      repository_url?: string;
      user?: RawUser | null;
      author_association?: string;
    };
  };
}

/**
 * Pull requests that reference an issue ("Fixes #12", or a mention), from the issue's timeline: only the bot
 * repository's own, opened by the coding agent or a maintainer. Anyone can mention an issue from any repository,
 * and the page links what it lists here.
 */
async function linkedPulls(issue: number): Promise<NonNullable<Item["linked"]>> {
  const events = await gh<TimelineEvent[]>("GET", `/repos/${REPO}/issues/${issue}/timeline?per_page=100`);
  const seen = new Map<number, NonNullable<Item["linked"]>[number]>();
  for (const e of events) {
    const src = e.source?.issue;
    if (e.event !== "cross-referenced" || !src?.pull_request) continue;
    if (src.repository_url?.toLowerCase() !== `${API}/repos/${REPO}`.toLowerCase() || !trustedPull(src)) continue;
    const state = src.pull_request.merged_at ? "merged" : src.state === "closed" ? "closed" : src.draft ? "draft" : "open";
    seen.set(src.number, { number: src.number, url: src.html_url, title: src.title, state });
  }
  return [...seen.values()].sort((a, b) => b.number - a.number);
}

export interface Board {
  /** Open findings not yet approved: "Build it" votes. */
  findings: Item[];
  /** Open findings approved: the coding agent is writing the fix. */
  approved: Item[];
  /** Open pull requests, not drafts: "Ship it" votes. */
  pulls: Item[];
  /** Draft pull requests: still being written. */
  drafts: Item[];
  /** Open pull requests left out because neither the coding agent nor a maintainer opened them. */
  outside: number;
  /** Older pull requests that fix the same findings as a newer one: only the newest can be voted on. */
  superseded: { number: number; url: string; by: number }[];
  /** The last merged pull requests, newest first. */
  merged: Item[];
}

async function loadBoard(): Promise<Board> {
  const [issues, open, closed] = await Promise.all([
    gh<RawIssue[]>("GET", `/repos/${REPO}/issues?labels=${LABELS.finding.name}&state=open&per_page=50`),
    gh<RawPull[]>("GET", `/repos/${REPO}/pulls?state=open&per_page=30`),
    gh<RawPull[]>("GET", `/repos/${REPO}/pulls?state=closed&sort=updated&direction=desc&per_page=30`),
  ]);
  const findings = issues.filter((i) => !i.pull_request).map(fromIssue);
  const releasePull = (p: RawPull) => !!p.head?.ref?.startsWith(RELEASE_PREFIX);
  const proposed = open.filter((p) => !releasePull(p));
  const trusted = proposed.filter(trustedPull);
  const ready = trusted.filter((p) => !p.draft);
  // The list leaves out mergeability; each pull request's own record has it.
  const pulls = await Promise.all(
    ready.map(async (p) => {
      const full = await gh<RawPull & { mergeable_state?: string }>("GET", `/repos/${REPO}/pulls/${p.number}`).catch(() => null);
      return { ...fromPull(p), mergeable: full?.mergeable_state ?? "unknown" };
    }),
  );
  const approved = findings.filter((f) => f.labels.includes(LABELS.approved.name));
  await Promise.all(approved.map(async (f) => (f.linked = await linkedPulls(f.number).catch(() => []))));
  // A pull request that names no issue, opened by the coding agent while exactly one approved finding waits,
  // is that finding's: the coding agent works one task at a time.
  const waiting = approved.filter((f) => !f.linked?.length);
  const unnamed = [...pulls, ...trusted.filter((p) => p.draft).map(fromPull)].filter((p) => p.byBot && !p.fixes?.length);
  if (waiting.length === 1 && unnamed.length === 1) {
    const p = unnamed[0]!;
    waiting[0]!.linked = [{ number: p.number, url: p.url, title: p.title, state: open.find((o) => o.number === p.number)?.draft ? "draft" : "open" }];
    p.fixes = [waiting[0]!.number];
  }
  // One pull request per finding: when several fix the same findings (the coding agent got a task twice, say),
  // only the newest is up for a vote.
  const newest = new Map<number, number>();
  for (const p of pulls) for (const f of p.fixes ?? []) newest.set(f, Math.max(newest.get(f) ?? 0, p.number));
  const superseded = pulls
    .filter((p) => p.fixes?.length && p.fixes.every((f) => newest.get(f) !== p.number))
    .map((p) => ({ number: p.number, url: p.url, by: newest.get(p.fixes![0]!)! }));
  const live = pulls.filter((p) => !superseded.some((s) => s.number === p.number));
  return {
    findings: findings.filter((f) => !f.labels.includes(LABELS.approved.name)),
    approved,
    pulls: live,
    drafts: trusted.filter((p) => p.draft).map(fromPull),
    outside: proposed.length - trusted.length,
    superseded,
    // Since the last fresh start (src/reset.ts) only.
    merged: closed
      .filter((p) => p.merged_at && !releasePull(p) && p.merged_at >= (historySince() ?? ""))
      .sort((a, b) => (b.merged_at ?? "").localeCompare(a.merged_at ?? ""))
      .slice(0, 8)
      .map(fromPull),
  };
}

export const board = (fresh = false) => memo<Board>("github:board", fresh ? 0 : 60_000, loadBoard);

/** Opens an issue. `labelError` says why its labels could not be set; the issue exists either way. */
export async function createIssue(title: string, body: string, labels: string[]): Promise<{ number: number; url: string; labelError?: string }> {
  const r = await gh<{ number: number; html_url: string; labels: RawLabel[] }>("POST", `/repos/${REPO}/issues`, { title, body, labels });
  // GitHub drops labels on a new issue without an error unless the token may label (Issues: write). Anyone
  // can open an issue on a public repository, so the issue is there even when the labels are not.
  const missing = labels.filter((l) => !r.labels?.some((x) => x.name === l));
  if (missing.length) {
    try {
      await gh("POST", `/repos/${REPO}/issues/${r.number}/labels`, { labels: missing });
    } catch (err) {
      return { number: r.number, url: r.html_url, labelError: err instanceof Error ? err.message : String(err) };
    }
  }
  return { number: r.number, url: r.html_url };
}

/** Every issue the token's user opened, open or closed, newest first: up to 300, whatever their labels. */
export interface MyIssue {
  number: number;
  state: string;
  /** For a closed issue: completed or not_planned. */
  stateReason: string | null;
  labels: string[];
  body: string;
}

export async function issuesByMe(): Promise<MyIssue[]> {
  const out: MyIssue[] = [];
  for (let page = 1; page <= 3; page++) {
    const batch = await gh<(RawIssue & { state: string; state_reason?: string | null })[]>("GET", `/repos/${REPO}/issues?creator=${encodeURIComponent(await login())}&state=all&per_page=100&page=${page}`);
    out.push(
      ...batch
        .filter((i) => !i.pull_request)
        .map((i) => ({ number: i.number, state: i.state, stateReason: i.state_reason ?? null, labels: labelNames(i.labels), body: i.body ?? "" })),
    );
    if (batch.length < 100) break;
  }
  return out;
}

let me: string | null = null;
async function login(): Promise<string> {
  me ??= (await gh<{ login: string }>("GET", "/user")).login;
  return me;
}

export async function comment(number: number, body: string): Promise<void> {
  await gh("POST", `/repos/${REPO}/issues/${number}/comments`, { body });
}

export async function addLabel(number: number, label: string): Promise<void> {
  await gh("POST", `/repos/${REPO}/issues/${number}/labels`, { labels: [label] });
}

export async function closeIssue(number: number, reason: "completed" | "not_planned"): Promise<void> {
  await gh("PATCH", `/repos/${REPO}/issues/${number}`, { state: "closed", state_reason: reason });
}

export async function closePull(number: number): Promise<void> {
  await gh("PATCH", `/repos/${REPO}/pulls/${number}`, { state: "closed" });
}

/**
 * Whether the token may label issues (Issues: write), which approving a finding and filing one need. It adds
 * a label the issue already has, which changes nothing.
 */
export async function canLabel(issue: number): Promise<true | string> {
  try {
    await gh("POST", `/repos/${REPO}/issues/${issue}/labels`, { labels: [LABELS.finding.name] });
    return true;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Create the factory's labels if they are missing. Says in the logs what the token cannot do. */
export async function ensureLabels(): Promise<void> {
  for (const label of Object.values(LABELS)) {
    try {
      await gh("POST", `/repos/${REPO}/labels`, label);
      console.log(`[github] created the label ${label.name} on ${REPO}`);
    } catch (err) {
      if (err instanceof GitHubError && err.status === 422) continue; // already there
      console.error(`[github] label ${label.name}: ${err instanceof Error ? err.message : err}`);
    }
  }
}
