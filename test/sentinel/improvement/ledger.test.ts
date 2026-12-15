import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, MIN_TRACES_FOR_ABSENCE } from "../../../src/sentinel/vendor/checks/improvement/ledger.ts";
import type { Cluster, Proposal } from "../../../src/sentinel/vendor/checks/improvement/types.ts";

const DEP = "dep_1";
let clock = Date.parse("2026-11-01T00:00:00Z");
const nextAt = () => new Date((clock += 86400_000)).toISOString();

function cluster(id: string, title: string, share: number, extra: Partial<Cluster> = {}): Cluster {
  return {
    id, title, kind: "procedure", severity: "high", description: "", rootCause: `cause of ${title}`,
    traceIds: Array.from({ length: Math.max(1, Math.round(share * 100)) }, (_, i) => `${id}-t${i}`),
    impact: { traces: Math.round(share * 100), share, tokens: 0, cost: 0 },
    ...extra,
  };
}

function run(ledger: Ledger, clusters: Cluster[], opts: { build?: string; traces?: number } = {}) {
  const id = `run-${clock}`;
  const at = nextAt();
  const result = ledger.recordRun(DEP, { id, at, build: opts.build ?? "b1", traces: opts.traces ?? 100, flagged: clusters.length }, clusters);
  return { id, at, ...result };
}

const proposal = (clusterIds: string[], title = "Fix it"): Proposal => ({
  rank: 1, title, lens: "procedure", clusterIds, component: "tool_description", target: "", change: "x",
  suggestedText: "", evidenceTraceIds: [], expectedEffect: "", confidence: "high", risks: "",
});

describe("ledger", () => {
  test("a first run opens one new issue per cluster", () => {
    const ledger = new Ledger(null);
    const r = run(ledger, [cluster("c1", "Retries a bad argument", 0.2), cluster("c2", "Contradicts the policy tool", 0.1)]);
    expect(r.changes.new).toHaveLength(2);
    expect(ledger.issues(DEP).map((i) => [i.title, i.status])).toEqual([
      ["Retries a bad argument", "new"],
      ["Contradicts the policy tool", "new"],
    ]);
    expect(r.issueIds.get("c1")).toMatch(/^i-/);
  });

  test("a matched issue keeps its ID and moves with its share of traces", () => {
    const ledger = new Ledger(null);
    const first = run(ledger, [cluster("c1", "Loop", 0.2), cluster("c2", "Grounding", 0.2), cluster("c3", "Format", 0.2)]);
    const [loop, grounding, format] = ["c1", "c2", "c3"].map((c) => first.issueIds.get(c)!) as [string, string, string];
    const second = run(ledger, [
      cluster("x", "Loops on a bad argument", 0.1, { matchedIssueId: loop }),
      cluster("y", "Grounding again", 0.4, { matchedIssueId: grounding }),
      cluster("z", "Format", 0.21, { matchedIssueId: format }),
    ]);
    expect(second.issueIds.get("x")).toBe(loop);
    expect(second.changes).toMatchObject({ improving: [loop], worsening: [grounding], ongoing: [format], new: [] });
    expect(ledger.issues(DEP).find((i) => i.id === loop)!.sightings.map((s) => s.share)).toEqual([0.2, 0.1]);
  });

  test("an unknown or already-taken match falls back to a same-title match, else a new issue", () => {
    const ledger = new Ledger(null);
    const first = run(ledger, [cluster("c1", "Loop", 0.2)]);
    const loop = first.issueIds.get("c1")!;
    const second = run(ledger, [
      cluster("a", "Loop", 0.2, { matchedIssueId: "i-invented" }),
      cluster("b", "Something else", 0.1, { matchedIssueId: loop }),
    ]);
    expect(second.issueIds.get("a")).toBe(loop);
    expect(second.issueIds.get("b")).not.toBe(loop);
    expect(second.changes.new).toEqual([second.issueIds.get("b")!]);
  });

  test("an issue absent from runs with enough traces goes quiet, then resolved, and comes back as regressed", () => {
    const ledger = new Ledger(null);
    const id = run(ledger, [cluster("c1", "Loop", 0.2)]).issueIds.get("c1")!;
    expect(run(ledger, [], { traces: MIN_TRACES_FOR_ABSENCE - 1 }).changes.quiet).toEqual([]);
    expect(run(ledger, []).changes.quiet).toEqual([id]);
    expect(run(ledger, []).changes.resolved).toEqual([id]);
    expect(ledger.issues(DEP)[0]!.resolvedAt).toBeTruthy();
    const back = run(ledger, [cluster("c9", "Loop", 0.1, { matchedIssueId: id })]);
    expect(back.changes.regressed).toEqual([id]);
    expect(ledger.issues(DEP)[0]).toMatchObject({ status: "regressed", unseenRuns: 0 });
  });

  test("a fix is judged on the first run of a later build", () => {
    const ledger = new Ledger(null);
    const first = run(ledger, [cluster("c1", "Loop", 0.2), cluster("c2", "Grounding", 0.2), cluster("c3", "Format", 0.2)], { build: "b1" });
    ledger.addProposals(first.id, first.at, "b1", [proposal(["c1"], "Fix loop"), proposal(["c2"], "Fix grounding"), proposal(["c3"], "Fix format")], first.issueIds);
    expect(ledger.state(DEP).issues.flatMap((i) => i.proposals.map((p) => p.verdict))).toEqual(["pending", "pending", "pending"]);

    const [loop, grounding, format] = ["c1", "c2", "c3"].map((c) => first.issueIds.get(c)!) as [string, string, string];
    const after = run(ledger, [
      cluster("g", "Grounding", 0.35, { matchedIssueId: grounding }),
      cluster("f", "Format", 0.18, { matchedIssueId: format }),
    ], { build: "b2" });
    expect(after.changes.buildChanged).toEqual({ from: "b1", to: "b2" });
    const verdicts = Object.fromEntries(ledger.state(DEP).issues.map((i) => [i.id, i.proposals[0]!.verdict]));
    expect(verdicts).toEqual({ [loop]: "helped", [grounding]: "regressed", [format]: "no_effect" });

    const tldr = ledger.state(DEP).tldr;
    expect(tldr.lines[0]).toContain("Build b2 first seen");
    expect(tldr.lines[0]).toContain("Helped: Loop");
    expect(tldr.lines[0]).toContain("Worse: Grounding");
  });

  test("the TLDR headline counts open, new and resolved issues", () => {
    const ledger = new Ledger(null);
    run(ledger, [cluster("c1", "Loop", 0.2), cluster("c2", "Grounding", 0.1)]);
    expect(ledger.state(DEP).tldr.headline).toBe("2 open issues (2 new), 0 resolved in the last 30 days, over 1 run.");
    expect(ledger.state("other").tldr.headline).toBe("No runs yet.");
  });

  test("state survives a restart, and an export imports into an empty ledger", () => {
    const dir = mkdtempSync(join(tmpdir(), "midcourse-ledger-"));
    const a = new Ledger(dir);
    const first = run(a, [cluster("c1", "Loop", 0.2)]);
    a.addProposals(first.id, first.at, "b1", [proposal(["c1"])], first.issueIds);
    a.setNarrative(first.id, "One new issue.");
    a.db.close();

    const reopened = new Ledger(dir);
    expect(reopened.state(DEP).issues[0]).toMatchObject({ title: "Loop", status: "new" });
    expect(reopened.state(DEP).tldr.narrative).toBe("One new issue.");

    const exported = reopened.export(DEP);
    const fresh = new Ledger(null);
    expect(fresh.import(DEP, JSON.parse(JSON.stringify(exported)))).toEqual({ runs: 1, issues: 1 });
    expect(fresh.state(DEP)).toEqual(reopened.state(DEP));
    expect(() => fresh.import(DEP, { format: "nope" } as never)).toThrow("isn't an improvement ledger export");
  });
});
