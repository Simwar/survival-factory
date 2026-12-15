import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Cluster, Proposal } from "./types.ts";

// The agent's state across runs, one ledger per target deployment, in SQLite
// on the agent's /data volume (it survives restarts and redeploys). Each run
// matches its clusters to known issues, so an issue keeps one ID while it
// comes and goes, and each fix keeps the build it was proposed against, so the
// next build can say whether it helped.

export type IssueStatus = "new" | "ongoing" | "improving" | "worsening" | "regressed" | "quiet" | "resolved";
export type Verdict = "helped" | "no_effect" | "regressed" | "pending";

export interface Sighting {
  runId: string;
  at: string;
  build?: string;
  share: number;
  traces: number;
  cost: number;
  estRequestsPerDay?: number;
  estCostPerDay?: number;
  severity: Cluster["severity"];
}

export interface ProposalRecord {
  runId: string;
  at: string;
  build?: string;
  title: string;
  component: string;
  /** Whether the issue got better on the first build after this proposal. */
  verdict: Verdict;
}

export interface Issue {
  id: string;
  title: string;
  kind: Cluster["kind"];
  severity: Cluster["severity"];
  rootCause: string;
  status: IssueStatus;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt?: string;
  /** Runs in a row, with enough traces to tell, that didn't show the issue. */
  unseenRuns: number;
  sightings: Sighting[];
  proposals: ProposalRecord[];
}

export interface RunRecord {
  id: string;
  at: string;
  build?: string;
  traces: number;
  flagged: number;
  requestsPerDay?: number;
  costPerDay?: number;
}

export interface RunInput {
  id: string;
  at: string;
  build?: string;
  traces: number;
  flagged: number;
  requestsPerDay?: number;
  costPerDay?: number;
}

export interface RunChanges {
  new: string[];
  regressed: string[];
  improving: string[];
  worsening: string[];
  ongoing: string[];
  quiet: string[];
  resolved: string[];
  /** Set when this run saw a different build from the run before. */
  buildChanged?: { from?: string; to?: string };
}

export interface AgentState {
  deploymentId: string;
  runs: RunRecord[];
  issues: Issue[];
  tldr: Tldr;
}

export interface Tldr {
  headline: string;
  lines: string[];
  /** Written by the model on the last run, from the numbers above. Absent without a model. */
  narrative?: string;
}

/** A run this small says little about what's absent, so it never counts an issue as unseen. */
export const MIN_TRACES_FOR_ABSENCE = 20;
const RESOLVE_AFTER_UNSEEN = 2;
const CHANGE = 0.3;

export class Ledger {
  readonly db: Database;

  constructor(dataDir: string | null) {
    this.db = new Database(dataDir ? join(dataDir, "improvement.db") : ":memory:", { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, at TEXT NOT NULL, build TEXT,
        traces INTEGER NOT NULL, flagged INTEGER NOT NULL, requests_per_day REAL, cost_per_day REAL,
        narrative TEXT);
      CREATE INDEX IF NOT EXISTS runs_by_deployment ON runs (deployment_id, at);
      CREATE TABLE IF NOT EXISTS issues (
        id TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL,
        severity TEXT NOT NULL, root_cause TEXT NOT NULL, status TEXT NOT NULL, first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL, resolved_at TEXT, unseen_runs INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS issues_by_deployment ON issues (deployment_id);
      CREATE TABLE IF NOT EXISTS sightings (
        issue_id TEXT NOT NULL, run_id TEXT NOT NULL, at TEXT NOT NULL, build TEXT, share REAL NOT NULL,
        traces INTEGER NOT NULL, cost REAL NOT NULL, est_requests_per_day REAL, est_cost_per_day REAL,
        severity TEXT NOT NULL, PRIMARY KEY (issue_id, run_id));
      CREATE TABLE IF NOT EXISTS proposals (
        issue_id TEXT NOT NULL, run_id TEXT NOT NULL, at TEXT NOT NULL, build TEXT, title TEXT NOT NULL,
        component TEXT NOT NULL, PRIMARY KEY (issue_id, run_id, title));
    `);
  }

  /** Issues the diagnosis should match new clusters against: every issue not resolved, plus ones resolved in the last 30 days. */
  knownIssues(deploymentId: string): Issue[] {
    const since = new Date(Date.now() - 30 * 86400_000).toISOString();
    return this.issues(deploymentId).filter((i) => i.status !== "resolved" || (i.resolvedAt ?? "") >= since);
  }

  /**
   * Records a run: assigns each cluster an issue ID (the one the model matched,
   * if it names a known issue no other cluster took, else a new one), and
   * moves every open issue's status. Returns what changed.
   */
  recordRun(deploymentId: string, run: RunInput, clusters: (Cluster & { matchedIssueId?: string })[]): { changes: RunChanges; issueIds: Map<string, string> } {
    const known = new Map(this.issues(deploymentId).map((i) => [i.id, i]));
    const previousRun = this.runs(deploymentId).at(-1);
    const changes: RunChanges = { new: [], regressed: [], improving: [], worsening: [], ongoing: [], quiet: [], resolved: [] };
    if (previousRun && previousRun.build !== run.build && (previousRun.build || run.build)) {
      changes.buildChanged = { from: previousRun.build, to: run.build };
    }
    const issueIds = new Map<string, string>();
    const seen = new Set<string>();

    const tx = this.db.transaction(() => {
      this.db
        .query(`INSERT OR REPLACE INTO runs (id, deployment_id, at, build, traces, flagged, requests_per_day, cost_per_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(run.id, deploymentId, run.at, run.build ?? null, run.traces, run.flagged, run.requestsPerDay ?? null, run.costPerDay ?? null);

      for (const c of clusters) {
        const candidate = c.matchedIssueId && known.has(c.matchedIssueId) && !seen.has(c.matchedIssueId)
          ? c.matchedIssueId
          : sameTitle(known, c, seen);
        const share = c.impact?.share ?? 0;
        let id = candidate;
        if (!id) {
          id = `i-${crypto.randomUUID().slice(0, 8)}`;
          this.db
            .query(`INSERT INTO issues (id, deployment_id, title, kind, severity, root_cause, status, first_seen_at, last_seen_at, unseen_runs) VALUES (?, ?, ?, ?, ?, ?, 'new', ?, ?, 0)`)
            .run(id, deploymentId, c.title, c.kind, c.severity, c.rootCause, run.at, run.at);
          changes.new.push(id);
        } else {
          const issue = known.get(id)!;
          const last = issue.sightings.at(-1);
          let status: IssueStatus = "ongoing";
          if (issue.status === "resolved") status = "regressed";
          else if (last && share <= last.share * (1 - CHANGE)) status = "improving";
          else if (last && share >= last.share * (1 + CHANGE)) status = "worsening";
          changes[status === "regressed" ? "regressed" : status === "improving" ? "improving" : status === "worsening" ? "worsening" : "ongoing"].push(id);
          this.db
            .query(`UPDATE issues SET title = ?, severity = ?, root_cause = ?, status = ?, last_seen_at = ?, resolved_at = NULL, unseen_runs = 0 WHERE id = ?`)
            .run(c.title, c.severity, c.rootCause || issue.rootCause, status, run.at, id);
        }
        seen.add(id);
        issueIds.set(c.id, id);
        this.db
          .query(`INSERT OR REPLACE INTO sightings (issue_id, run_id, at, build, share, traces, cost, est_requests_per_day, est_cost_per_day, severity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, run.id, run.at, run.build ?? null, share, c.traceIds.length, c.impact?.cost ?? 0, c.impact?.estRequestsPerDay ?? null, c.impact?.estCostPerDay ?? null, c.severity);
      }

      if (run.traces >= MIN_TRACES_FOR_ABSENCE) {
        for (const issue of known.values()) {
          if (seen.has(issue.id) || issue.status === "resolved") continue;
          const unseen = issue.unseenRuns + 1;
          const resolved = unseen >= RESOLVE_AFTER_UNSEEN;
          this.db
            .query(`UPDATE issues SET status = ?, unseen_runs = ?, resolved_at = ? WHERE id = ?`)
            .run(resolved ? "resolved" : "quiet", unseen, resolved ? run.at : null, issue.id);
          changes[resolved ? "resolved" : "quiet"].push(issue.id);
        }
      }
    });
    tx();
    return { changes, issueIds };
  }

  addProposals(runId: string, at: string, build: string | undefined, proposals: Proposal[], issueIds: Map<string, string>): void {
    const insert = this.db.query(`INSERT OR IGNORE INTO proposals (issue_id, run_id, at, build, title, component) VALUES (?, ?, ?, ?, ?, ?)`);
    const tx = this.db.transaction(() => {
      for (const p of proposals) {
        for (const clusterId of p.clusterIds) {
          const issueId = issueIds.get(clusterId);
          if (issueId) insert.run(issueId, runId, at, build ?? null, p.title, p.component);
        }
      }
    });
    tx();
  }

  setNarrative(runId: string, narrative: string): void {
    this.db.query(`UPDATE runs SET narrative = ? WHERE id = ?`).run(narrative, runId);
  }

  runs(deploymentId: string): RunRecord[] {
    return (this.db.query(`SELECT * FROM runs WHERE deployment_id = ? ORDER BY at`).all(deploymentId) as any[]).map((r) => ({
      id: r.id, at: r.at, build: r.build ?? undefined, traces: r.traces, flagged: r.flagged,
      requestsPerDay: r.requests_per_day ?? undefined, costPerDay: r.cost_per_day ?? undefined,
    }));
  }

  issues(deploymentId: string): Issue[] {
    const rows = this.db.query(`SELECT * FROM issues WHERE deployment_id = ? ORDER BY first_seen_at`).all(deploymentId) as any[];
    const sightings = this.db.query(`SELECT * FROM sightings WHERE issue_id = ? ORDER BY at`);
    const proposals = this.db.query(`SELECT * FROM proposals WHERE issue_id = ? ORDER BY at`);
    return rows.map((r) => {
      const s: Sighting[] = (sightings.all(r.id) as any[]).map((x) => ({
        runId: x.run_id, at: x.at, build: x.build ?? undefined, share: x.share, traces: x.traces, cost: x.cost,
        estRequestsPerDay: x.est_requests_per_day ?? undefined, estCostPerDay: x.est_cost_per_day ?? undefined, severity: x.severity,
      }));
      const issue: Issue = {
        id: r.id, title: r.title, kind: r.kind, severity: r.severity, rootCause: r.root_cause, status: r.status,
        firstSeenAt: r.first_seen_at, lastSeenAt: r.last_seen_at, resolvedAt: r.resolved_at ?? undefined,
        unseenRuns: r.unseen_runs, sightings: s, proposals: [],
      };
      issue.proposals = (proposals.all(r.id) as any[]).map((p) => ({
        runId: p.run_id, at: p.at, build: p.build ?? undefined, title: p.title, component: p.component, verdict: "pending" as Verdict,
      }));
      return issue;
    });
  }

  state(deploymentId: string): AgentState {
    const runs = this.runs(deploymentId);
    const issues = this.issues(deploymentId);
    for (const issue of issues) {
      for (const p of issue.proposals) p.verdict = verdictFor(issue, p, runs);
    }
    const narrative = (this.db.query(`SELECT narrative FROM runs WHERE deployment_id = ? AND narrative IS NOT NULL ORDER BY at DESC LIMIT 1`).get(deploymentId) as any)?.narrative;
    return { deploymentId, runs, issues, tldr: { ...buildTldr(issues, runs), narrative: narrative ?? undefined } };
  }

  /** The deployment's whole state as one JSON document, to back up or move. */
  export(deploymentId: string): LedgerExport {
    const tables = ["runs", "issues"] as const;
    const out: LedgerExport = { format: "midcourse-ledger/v1", deploymentId, exportedAt: new Date().toISOString(), runs: [], issues: [], sightings: [], proposals: [] };
    for (const t of tables) out[t] = this.db.query(`SELECT * FROM ${t} WHERE deployment_id = ?`).all(deploymentId) as any[];
    const ids = out.issues.map((i: any) => i.id);
    for (const t of ["sightings", "proposals"] as const) {
      out[t] = ids.flatMap((id: string) => this.db.query(`SELECT * FROM ${t} WHERE issue_id = ?`).all(id) as any[]);
    }
    return out;
  }

  /** Replaces the deployment's state with an export. Rows for other deployments are untouched. */
  import(deploymentId: string, data: LedgerExport): { runs: number; issues: number } {
    if (data?.format !== "midcourse-ledger/v1") throw new Error("This isn't an improvement ledger export.");
    const tx = this.db.transaction(() => {
      const ids = (this.db.query(`SELECT id FROM issues WHERE deployment_id = ?`).all(deploymentId) as any[]).map((r) => r.id);
      for (const id of ids) {
        this.db.query(`DELETE FROM sightings WHERE issue_id = ?`).run(id);
        this.db.query(`DELETE FROM proposals WHERE issue_id = ?`).run(id);
      }
      this.db.query(`DELETE FROM issues WHERE deployment_id = ?`).run(deploymentId);
      this.db.query(`DELETE FROM runs WHERE deployment_id = ?`).run(deploymentId);
      for (const r of data.runs) {
        this.db.query(`INSERT INTO runs (id, deployment_id, at, build, traces, flagged, requests_per_day, cost_per_day, narrative) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(r.id, deploymentId, r.at, r.build, r.traces, r.flagged, r.requests_per_day, r.cost_per_day, r.narrative);
      }
      for (const i of data.issues) {
        this.db.query(`INSERT INTO issues (id, deployment_id, title, kind, severity, root_cause, status, first_seen_at, last_seen_at, resolved_at, unseen_runs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(i.id, deploymentId, i.title, i.kind, i.severity, i.root_cause, i.status, i.first_seen_at, i.last_seen_at, i.resolved_at, i.unseen_runs);
      }
      for (const s of data.sightings) {
        this.db.query(`INSERT INTO sightings (issue_id, run_id, at, build, share, traces, cost, est_requests_per_day, est_cost_per_day, severity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(s.issue_id, s.run_id, s.at, s.build, s.share, s.traces, s.cost, s.est_requests_per_day, s.est_cost_per_day, s.severity);
      }
      for (const p of data.proposals) {
        this.db.query(`INSERT INTO proposals (issue_id, run_id, at, build, title, component) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(p.issue_id, p.run_id, p.at, p.build, p.title, p.component);
      }
    });
    tx();
    return { runs: data.runs.length, issues: data.issues.length };
  }
}

export interface LedgerExport {
  format: "midcourse-ledger/v1";
  deploymentId: string;
  exportedAt: string;
  runs: any[];
  issues: any[];
  sightings: any[];
  proposals: any[];
}

function sameTitle(known: Map<string, Issue>, c: Cluster, taken: Set<string>): string | undefined {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  for (const issue of known.values()) {
    if (!taken.has(issue.id) && issue.kind === c.kind && norm(issue.title) === norm(c.title)) return issue.id;
  }
  return undefined;
}

/**
 * A fix's verdict: compare the issue's share on the proposal's build with its
 * share on the first later build that a run saw. Gone or halved is helped, up
 * by half is regressed, anything else is no effect. Pending until a run sees a
 * new build.
 */
export function verdictFor(issue: Issue, p: ProposalRecord, runs: RunRecord[]): Verdict {
  const later = runs.filter((r) => r.at > p.at && r.build && r.build !== p.build);
  const next = later[0];
  if (!next || !p.build) return "pending";
  const onNewBuild = runs.filter((r) => r.build === next.build && r.at >= next.at);
  const before = issue.sightings.filter((s) => s.build === p.build);
  const beforeShare = before.length ? before.reduce((n, s) => n + s.share, 0) / before.length : 0;
  const afterRuns = onNewBuild.filter((r) => r.traces >= MIN_TRACES_FOR_ABSENCE || issue.sightings.some((s) => s.runId === r.id));
  if (!afterRuns.length) return "pending";
  const afterShares = afterRuns.map((r) => issue.sightings.find((s) => s.runId === r.id)?.share ?? 0);
  const afterShare = afterShares.reduce((n, s) => n + s, 0) / afterShares.length;
  if (afterShare <= beforeShare * 0.5) return "helped";
  if (beforeShare > 0 && afterShare >= beforeShare * 1.5) return "regressed";
  return "no_effect";
}

const OPEN: IssueStatus[] = ["new", "ongoing", "improving", "worsening", "regressed", "quiet"];

/** The state at a glance, from the numbers alone. */
export function buildTldr(issues: Issue[], runs: RunRecord[]): Tldr {
  if (!runs.length) return { headline: "No runs yet.", lines: [] };
  const open = issues.filter((i) => OPEN.includes(i.status));
  const count = (s: IssueStatus) => open.filter((i) => i.status === s).length;
  const monthAgo = new Date(Date.now() - 30 * 86400_000).toISOString();
  const resolved = issues.filter((i) => i.status === "resolved" && (i.resolvedAt ?? "") >= monthAgo);
  const parts = [
    count("new") && `${count("new")} new`,
    count("worsening") && `${count("worsening")} worsening`,
    count("regressed") && `${count("regressed")} back after a fix`,
    count("improving") && `${count("improving")} improving`,
  ].filter(Boolean);
  const headline = `${open.length} open ${open.length === 1 ? "issue" : "issues"}${parts.length ? ` (${parts.join(", ")})` : ""}, ${resolved.length} resolved in the last 30 days, over ${runs.length} ${runs.length === 1 ? "run" : "runs"}.`;

  const lines: string[] = [];
  const last = runs.at(-1)!;
  let deployRun: RunRecord | undefined;
  for (let i = 1; i < runs.length; i++) {
    if (runs[i]!.build && runs[i]!.build !== runs[i - 1]!.build) deployRun = runs[i];
  }
  if (deployRun) {
    const verdicts = issues.flatMap((i) => i.proposals.map((p) => ({ issue: i, p, v: verdictFor(i, p, runs) })))
      .filter((x) => x.v !== "pending" && x.p.build !== deployRun.build && x.p.at < deployRun.at);
    const by = (v: Verdict) => [...new Set(verdicts.filter((x) => x.v === v).map((x) => x.issue.title))];
    const bits = [
      by("helped").length && `Helped: ${by("helped").join("; ")}`,
      by("no_effect").length && `No effect: ${by("no_effect").join("; ")}`,
      by("regressed").length && `Worse: ${by("regressed").join("; ")}`,
    ].filter(Boolean);
    lines.push(`Build ${deployRun.build} first seen ${deployRun.at.slice(0, 10)}.${bits.length ? ` Fixes proposed before it: ${bits.join(". ")}.` : " No proposed fix has a verdict yet."}`);
  }
  const ranked = [...open].sort((a, b) => weight(b) - weight(a)).slice(0, 3);
  if (ranked.length) {
    lines.push(`Top open: ${ranked.map((i) => {
      const s = i.sightings.at(-1);
      const cost = s?.estCostPerDay !== undefined ? `, ~$${s.estCostPerDay.toFixed(2)}/day` : "";
      return `${i.title} (${i.status}, ${Math.round((s?.share ?? 0) * 100)}% of traces${cost})`;
    }).join("; ")}.`);
  }
  if (resolved.length) lines.push(`Resolved: ${resolved.slice(-3).map((i) => i.title).join("; ")}.`);
  const first = runs.find((r) => r.costPerDay !== undefined);
  if (first && last.costPerDay !== undefined && first !== last) {
    lines.push(`Model spend is $${last.costPerDay.toFixed(2)}/day, against $${first.costPerDay!.toFixed(2)}/day on ${first.at.slice(0, 10)}.`);
  }
  return { headline, lines };
}

function weight(i: Issue): number {
  const s = i.sightings.at(-1);
  const sev = { high: 3, medium: 2, low: 1 }[i.severity];
  return sev * (s?.share ?? 0) + (s?.estCostPerDay ?? 0) / 100;
}
