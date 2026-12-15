import { describe, expect, test } from "bun:test";
import { extractContext, formatContext } from "../../../src/sentinel/vendor/shared/context.ts";

const PROMPT = "You are Demo Builder. Build and deploy a demo for the user's API, then share its links.";

describe("extractContext", () => {
  test("reads an OpenAI-style message array and function tools", () => {
    const ctx = extractContext({
      input: [
        { role: "system", content: PROMPT },
        { role: "user", content: "hi" },
      ],
      model_parameters: { tools: [{ type: "function", function: { name: "deployDemo", description: "Deploys the demo." } }] },
    });
    expect(ctx).toEqual({ systemPrompt: PROMPT, tools: [{ name: "deployDemo", description: "Deploys the demo." }] });
  });

  test("reads OpenTelemetry GenAI parts and a JSON-encoded input", () => {
    const input = JSON.stringify([
      { role: "system", parts: [{ type: "text", content: PROMPT }] },
      { role: "user", parts: [{ type: "text", content: "yes" }] },
    ]);
    expect(extractContext({ input })?.systemPrompt).toBe(PROMPT);
  });

  test("reads an AI SDK request with a system field and a tool map, keeping each parameter schema", () => {
    const ctx = extractContext({
      input: { system: PROMPT, messages: [{ role: "user", content: "x" }] },
      metadata: { tools: { lookupPrice: { description: "Looks up a price.", inputSchema: {} }, noDescription: { parameters: {} } } },
    });
    expect(ctx?.systemPrompt).toBe(PROMPT);
    expect(ctx?.tools).toEqual([
      { name: "lookupPrice", description: "Looks up a price.", schema: {} },
      { name: "noDescription", description: "", schema: {} },
    ]);
  });

  test("reads Mastra agent instructions from metadata", () => {
    expect(extractContext({ metadata: { agent: { instructions: PROMPT } } })?.systemPrompt).toBe(PROMPT);
  });

  test("returns null when the observation holds neither", () => {
    expect(extractContext({ input: [{ role: "user", content: "hello" }], output: "hi" })).toBeNull();
    expect(extractContext({})).toBeNull();
  });

  test("does not mistake an arbitrary named object for a tool", () => {
    expect(extractContext({ input: { user: { name: "Ada" }, items: [{ name: "x" }] } })).toBeNull();
  });
});

test("formatContext renders the prompt and tools for the analysis", () => {
  expect(formatContext({ systemPrompt: PROMPT, tools: [{ name: "deployDemo", description: "" }] })).toBe(
    `SYSTEM PROMPT\n${PROMPT}\n\nTOOLS\n- deployDemo: (no description)`,
  );
});
