import type { Cluster, Proposal } from "./types.ts";

// The prompt a person pastes into a coding agent for one proposed fix. The
// frame is fixed here, so it reads the same way every run; inside it go the
// model's own words for the problem and the change, which every analysis
// already shows.

export function fixPrompt(p: Proposal, clusters: Cluster[], agentName: string): string {
  const mine = clusters.filter((c) => p.clusterIds.includes(c.id));
  const where = [p.component.replace(/_/g, " "), p.target].filter(Boolean).join(", ");
  const lines = [
    `Sentinel analyzed the agent "${agentName}" from its Astropods traces and found a recurring problem. Fix it in this codebase.`,
    "",
  ];
  for (const c of mine) {
    lines.push(`Problem: ${c.title}`);
    if (c.description) lines.push(c.description);
    if (c.rootCause) lines.push(`Likely cause: ${c.rootCause}`);
    lines.push("");
  }
  lines.push(`Change (${where}): ${p.change}`);
  if (p.suggestedText) lines.push("", "Use this text:", p.suggestedText);
  lines.push("");
  if (p.expectedEffect) lines.push(`Expected effect: ${p.expectedEffect}`);
  if (p.risks) lines.push(`Watch for: ${p.risks}`);
  lines.push("", "Rules: change only what this fix needs, keep everything that works today working, and never copy conversation content into code or tests.");
  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}
