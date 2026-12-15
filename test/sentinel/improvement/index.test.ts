import { describe, expect, test } from "bun:test";
import { findingsOf, type ImprovementState, STATE_FORMAT, trimState, verdict } from "../../../src/sentinel/vendor/checks/improvement/index.ts";
import type { Analysis, Cluster, Proposal } from "../../../src/sentinel/vendor/checks/improvement/types.ts";

const cluster = (id: string, issueId?: string): Cluster =>
  ({ id, issueId, title: `Cluster ${id}`, kind: "procedure", severity: "high", description: "Desc.", rootCause: "Cause.", traceIds: ["tr-1"] }) as Cluster;

const proposal = (clusterIds: string[], prompt = "Fix it."): Proposal =>
  ({ rank: 1, title: "Proposal", lens: "procedure", clusterIds, component: "system_prompt", target: "Pricing section", change: "Change.", suggestedText: "", evidenceTraceIds: ["tr-2"], expectedEffect: "", confidence: "high", risks: "", prompt }) as Proposal;

function analysis(clusters: Cluster[], proposals: Proposal[], resolved: string[] = []): Analysis {
  return { clusters, proposals, stateChanges: { new: [], regressed: [], worsening: [], improving: [], ongoing: [], quiet: [], resolved } } as unknown as Analysis;
}

describe("improvement findings", () => {
  test("an issue with a proposed fix is a code change fingerprinted by its ledger issue ID", () => {
    const [f] = findingsOf(analysis([cluster("c1", "i-abc123")], [proposal(["c1"])]), []);
    expect(f).toMatchObject({ fingerprint: "improvement:issue:i-abc123", action: { type: "code_change" }, prompt: "Fix it.", label: "improvement" });
    expect(f!.traces).toEqual(["tr-1", "tr-2"]);
  });

  test("an issue with no proposal has a fingerprint and no action", () => {
    const [f] = findingsOf(analysis([cluster("c1", "i-abc123")], []), []);
    expect(f!.fingerprint).toBe("improvement:issue:i-abc123");
    expect(f!.action).toBeUndefined();
  });

  test("a proposal tied to no issue and sharing no trace with one is fingerprinted by its component alone", () => {
    const findings = findingsOf(analysis([cluster("c1", "i-abc123")], [proposal([])]), []);
    expect(findings[1]).toMatchObject({ fingerprint: "improvement:proposal:system_prompt", action: { type: "code_change" }, prompt: "Fix it." });
  });

  test("untied proposals for the same component get the same fingerprint whatever the model calls their target", () => {
    const run = (target: string, title: string) => findingsOf(analysis([], [{ ...proposal([]), target, title }]), [])[0]!.fingerprint;
    expect(run("Pricing section", "Quote prices from get_price")).toBe(run("Price rules", "Always look up prices"));
  });

  test("untied proposals for one component merge into one finding with every change in its prompt", () => {
    const second = { ...proposal([], "Fix the tone."), rank: 2, title: "Soften refusals", target: "Tone", change: "Explain refusals.", evidenceTraceIds: ["tr-3"] };
    const other = { ...proposal([], "Add a tool."), rank: 3, component: "new_tool" as const, evidenceTraceIds: ["tr-4"] };
    const findings = findingsOf(analysis([], [proposal([]), second, other]), []);
    expect(findings.map((f) => f.fingerprint)).toEqual(["improvement:proposal:system_prompt", "improvement:proposal:new_tool"]);
    expect(findings[0]!.traces).toEqual(["tr-2", "tr-3"]);
    expect(findings[0]!.prompt).toBe("Fix it.\n\nAlso proposed (system prompt, Tone): Explain refusals.");
  });

  test("an untied proposal joins the issue whose traces it shares most, and takes its fingerprint", () => {
    const c1 = cluster("c1", "i-one");
    const c2 = { ...cluster("c2", "i-two"), traceIds: ["tr-2", "tr-5"] };
    const findings = findingsOf(analysis([c1, c2], [{ ...proposal([]), evidenceTraceIds: ["tr-2", "tr-5"] }]), []);
    expect(findings.map((f) => f.fingerprint)).toEqual(["improvement:issue:i-one", "improvement:issue:i-two"]);
    expect(findings[0]!.action, "the issue sharing fewer traces gets no fix").toBeUndefined();
    expect(findings[1]).toMatchObject({ action: { type: "code_change" }, prompt: "Fix it." });
  });

  test("an untied proposal that joins an issue with its own fix adds a line to that fix's prompt", () => {
    const untied = { ...proposal([], "Other."), title: "Other", target: "Refunds", change: "Confirm refunds.", evidenceTraceIds: ["tr-1"] };
    const findings = findingsOf(analysis([cluster("c1", "i-one")], [proposal(["c1"]), untied]), []);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.prompt).toBe("Fix it.\n\nAlso proposed (system prompt, Refunds): Confirm refunds.");
  });

  test("a resolved issue keeps its issue fingerprint and gets no action", () => {
    const findings = findingsOf(analysis([], [], ["i-old"]), [{ id: "i-old", title: "Old issue" }]);
    expect(findings).toEqual([{ title: "Old issue", severity: "info", why: "Resolved: not seen in the last two runs.", fingerprint: "improvement:issue:i-old" }]);
  });
});

describe("trimState", () => {
  test("drops the oldest runs, and issues seen only in them, until the state fits", () => {
    const runs = Array.from({ length: 30 }, (_, i) => ({ id: `r${i}`, at: `2026-11-${String(i + 1).padStart(2, "0")}`, traces: 1, flagged: 1 }));
    const state: ImprovementState = {
      format: STATE_FORMAT,
      lastPulledAt: "2026-12-01",
      ledger: {
        format: "midcourse-ledger/v1", deploymentId: "dep_1", exportedAt: "", runs,
        issues: runs.map((_r, i) => ({ id: `i${i}`, title: "x".repeat(2000) })),
        sightings: runs.map((r, i) => ({ issue_id: `i${i}`, run_id: r.id })),
        proposals: [],
      },
    };
    const trimmed = trimState(state, 20_000);
    expect(Buffer.byteLength(JSON.stringify(trimmed))).toBeLessThanOrEqual(20_000);
    expect(trimmed.ledger!.runs.at(-1)!.id, "the newest run stays").toBe("r29");
    expect(trimmed.ledger!.issues.map((i) => i.id)).toEqual(trimmed.ledger!.runs.map((r) => `i${r.id.slice(1)}`));
    expect(trimState(state, 1_000_000)).toEqual(state);
  });
});

describe("verdict without a compose summary", () => {
  const base = { summary: "", stats: { traces: 15, flagged: 0 }, clusters: [] as unknown[], usage: { calls: 0, promptTokens: 0, completionTokens: 0 } };
  test("says no model is configured only when no model call ran", () => {
    expect(verdict(base as never)).toBe("0 of 15 traces were flagged; no model is configured, so there is no diagnosis.");
  });
  test("counts the issues when the model ran but composition failed", () => {
    expect(verdict({ ...base, clusters: [{}, {}, {}], usage: { ...base.usage, calls: 4 } } as never)).toBe("Found 3 issues in 15 traces.");
  });
});
