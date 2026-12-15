import { describe, expect, test } from "bun:test";
import { tracesFromItems } from "../../../src/sentinel/vendor/shared/bundle.ts";

describe("tracesFromItems", () => {
  test("drops the sentinel's own runs so it never reports on itself", () => {
    const traces = tracesFromItems([
      { trace: { trace_id: "agent-1", name: "chat" } },
      { trace: { trace_id: "self-1", name: "sentinel_run" } },
      { trace: { trace_id: "self-2", name: "run", metadata: { attributes: { "astro.component": "companion" } } } },
    ]);
    expect(traces.map((t) => t.id), "only the agent's own trace remains").toEqual(["agent-1"]);
  });
});
