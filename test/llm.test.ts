import { expect, test } from "bun:test";
import { llmConfigFromEnv } from "../src/sentinel/vendor/shared/llm.ts";

test("the sentinel calls the AI Gateway's Anthropic endpoint, with the gateway's name for the model", () => {
  const cfg = llmConfigFromEnv({ LLM_MODEL: "claude-opus-5-5", ASTRO_GATEWAY_URL: "https://aig.example/", ASTRO_GATEWAY_API_KEY: "gw-key" });
  expect(cfg).toEqual({ provider: "anthropic", baseUrl: "https://aig.example/anthropic", apiKey: "gw-key", model: "bedrock/claude-opus-5-5" });
  expect(llmConfigFromEnv({ MODEL_DEFAULT: "bedrock/claude-sonnet-5-5", ASTRO_GATEWAY_URL: "https://aig.example", ASTRO_GATEWAY_API_KEY: "k" })?.model).toBe("bedrock/claude-sonnet-5-5");
});

test("an Anthropic key, when set, still calls Anthropic directly", () => {
  const cfg = llmConfigFromEnv({ ANTHROPIC_API_KEY: "sk", LLM_MODEL: "claude-opus-5-5", ASTRO_GATEWAY_URL: "https://aig.example", ASTRO_GATEWAY_API_KEY: "k" });
  expect(cfg).toEqual({ provider: "anthropic", baseUrl: "", apiKey: "sk", model: "claude-opus-5-5" });
});

test("no key and no gateway: no model", () => {
  expect(llmConfigFromEnv({ LLM_MODEL: "claude-opus-5-5" })).toBeNull();
});
