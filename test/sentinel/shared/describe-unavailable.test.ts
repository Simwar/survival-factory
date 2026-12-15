import { describe, expect, test } from "bun:test";
import { describeUnavailable } from "../../../src/sentinel/vendor/shared/astropods.ts";

describe("describeUnavailable", () => {
  test("words a trace listing that failed after its retries", () => {
    expect(describeUnavailable("GET /deployments/dep_1/observability/traces answered 502 (after 4 attempts)")).toBe(
      "Astropods didn't return the traces (HTTP 502, 4 tries). This is usually temporary.",
    );
  });

  test("keeps the count when most traces couldn't be read", () => {
    expect(describeUnavailable("2 of 3 traces couldn't be read from Astropods. The last error: GET /deployments/d/observability/traces/b answered 503 (after 4 attempts)")).toBe(
      "2 of 3 traces couldn't be read from Astropods (HTTP 503, 4 tries). This is usually temporary.",
    );
  });

  test("words a timeout on another read", () => {
    expect(describeUnavailable("The operation timed out. (after 4 attempts)")).toBe("Astropods didn't return its data (no answer in time, 4 tries). This is usually temporary.");
  });

  test("leaves other failures to the caller", () => {
    expect(describeUnavailable("GET /deployments/d answered 404: deployment not found")).toBeNull();
  });
});
