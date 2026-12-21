// The sentinel's saved state: where its next run starts reading traces, and its issue ledger.
import { db } from "../store";
import { STATE_FORMAT, type ImprovementState } from "./vendor/checks/improvement/index.ts";

export const STATE = "sentinel:state";

/** Read traces only from `at` on: a fresh start (src/reset.ts) leaves everything before it behind. */
export async function startSentinelFrom(at: string): Promise<void> {
  await db.setJSON(STATE, { format: STATE_FORMAT, lastPulledAt: at } satisfies ImprovementState);
}
