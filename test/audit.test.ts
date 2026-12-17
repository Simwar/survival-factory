import { afterAll, expect, test } from "bun:test";

// Capture what the factory exports to the OTLP endpoint. The tracer keeps the fetch it was built with, so the
// stub goes in before the import.
const exported: unknown[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input) === "http://otel.test/v1/traces") {
    exported.push(JSON.parse(String(init?.body)));
    return new Response("{}");
  }
  return realFetch(input, init);
}) as typeof fetch;
process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://otel.test";
const { record } = await import("../src/audit");
afterAll(() => {
  globalThis.fetch = realFetch;
});

type Attr = { key: string; value: { stringValue?: string; intValue?: string; boolValue?: boolean } };
const attrs = (span: { attributes: Attr[] }) =>
  Object.fromEntries(span.attributes.map((a) => [a.key, a.value.stringValue ?? a.value.intValue ?? a.value.boolValue]));

test("a vote becomes a trace with who voted, on what, and the tally after", async () => {
  record({
    name: "Build it: yes on #12",
    who: { id: "user_01ABC", email: "voter@example.com", name: "Voter", admin: false },
    session: "finding:12",
    attributes: { "factory.kind": "finding", "factory.number": 12, "factory.vote": "yes" },
    input: { kind: "finding", number: 12, title: "Dig for stone", vote: "yes" },
    output: { yes: 1, no: 0, threshold: 1 },
  });
  for (let i = 0; i < 50 && !exported.length; i++) await new Promise((r) => setTimeout(r, 10));
  const batch = exported[0] as { resourceSpans: { resource: { attributes: Attr[] }; scopeSpans: { spans: (Record<string, unknown> & { attributes: Attr[] })[] }[] }[] };
  const resource = attrs(batch.resourceSpans[0]!.resource);
  expect(resource["service.name"]).toBe("survival-factory");
  const span = batch.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
  const a = attrs(span);
  expect(span.name).toBe("Build it: yes on #12");
  expect(a["langfuse.user.id"]).toBe("user_01ABC"); // Astropods shows the person
  expect(a["session.id"]).toBe("finding:12"); // one session per proposal
  expect(a["factory.vote"]).toBe("yes");
  expect(a["factory.admin"]).toBe(false);
  expect(JSON.stringify(span)).not.toContain("voter@example.com"); // the ID, never the email
  expect(JSON.stringify(span)).toContain("Dig for stone");
});
