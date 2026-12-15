import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chatJSON, TruncatedReplyError } from "../../../src/sentinel/vendor/shared/llm.ts";
import { Tracer } from "../../../src/sentinel/vendor/shared/telemetry.ts";

type Reply = { content: string; finishReason: string };
const replies: Reply[] = [];
const requests: { max_tokens: number; messages: { role: string; content: string }[] }[] = [];

const gateway = Bun.serve({
  port: 0,
  async fetch(req) {
    requests.push((await req.json()) as (typeof requests)[number]);
    const reply = replies.shift() ?? { content: "{}", finishReason: "stop" };
    return Response.json({
      choices: [{ message: { content: reply.content }, finish_reason: reply.finishReason }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
  },
});
afterAll(() => gateway.stop());

const llm = { baseUrl: `http://localhost:${gateway.port}/v1`, apiKey: "k", model: "m" };
const usage = () => ({ calls: 0, promptTokens: 0, completionTokens: 0 });
const cutOff = { content: '{"clusters":[{"id":"c1","title":"Retr', finishReason: "length" };
const trace = () => ({ parent: new Tracer(null, "sentinel", false).startTrace("x"), name: "diagnose" });

beforeEach(() => {
  replies.length = 0;
  requests.length = 0;
});

describe("chatJSON with a reply cut off at the token cap", () => {
  test("retries once with double the cap and a request for a shorter reply", async () => {
    replies.push(cutOff, { content: '{"clusters":[]}', finishReason: "stop" });
    const spent = usage();
    expect(await chatJSON(llm, "system", "user input", spent, 4000, trace())).toEqual({ clusters: [] });
    expect(requests.map((r) => r.max_tokens)).toEqual([4000, 8000]);
    expect(requests[1]!.messages).toHaveLength(2);
    expect(requests[1]!.messages[1]!.content).toStartWith("user input\n\n");
    expect(requests[1]!.messages[1]!.content).toContain("shorter: fewer items");
    expect(spent.calls).toBe(2);
  });

  test("names the step and the final cap when the retry is cut off too", async () => {
    replies.push(cutOff, cutOff);
    const error = await chatJSON<never>(llm, "system", "user", usage(), 4000, trace()).catch((e: Error) => e);
    expect(error).toBeInstanceOf(TruncatedReplyError);
    expect(error.message).toBe("The model's reply for diagnose was cut off at 8000 tokens.");
    expect(requests).toHaveLength(2);
  });

  test("keeps the retry within 16000 tokens", async () => {
    replies.push(cutOff, { content: "{}", finishReason: "stop" });
    await chatJSON(llm, "system", "user", usage(), 12000);
    expect(requests.map((r) => r.max_tokens)).toEqual([12000, 16000]);
  });

  test("a complete reply that isn't JSON still gets the not-valid-JSON retry", async () => {
    replies.push({ content: "Sure, here it is", finishReason: "stop" }, { content: '{"ok":true}', finishReason: "stop" });
    expect(await chatJSON(llm, "system", "user", usage(), 4000)).toEqual({ ok: true });
    expect(requests.map((r) => r.max_tokens)).toEqual([4000, 4000]);
    expect(requests[1]!.messages.at(-1)!.content).toContain("not valid JSON");
  });
});
