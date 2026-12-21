// Where the factory's history starts: set by a fresh start (src/reset.ts), read by the parts that look back.
let since: string | null = null;
let pending = false;

/** When the last fresh start began (or finished), ISO, or null when there never was one. */
export const historySince = () => since;
/** True while a fresh start waits for the bot to run and then to be paused. */
export const resetPending = () => pending;

export function setHistory(at: string | null, isPending: boolean): void {
  since = at;
  pending = isPending;
}
