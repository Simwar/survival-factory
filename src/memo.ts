// One upstream call per key per `ttlMs`, however many people have the page open. A failed refresh keeps
// serving the last good value and reports the error beside it.
type Entry<T> = { value?: T; at: number; error?: string; pending?: Promise<void> };

const entries = new Map<string, Entry<unknown>>();

export interface Memoized<T> {
  value?: T;
  error?: string;
  /** When the value was fetched, ISO. */
  at?: string;
}

export async function memo<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<Memoized<T>> {
  let e = entries.get(key) as Entry<T> | undefined;
  if (!e) entries.set(key, (e = { at: 0 }));
  const entry = e;
  if (Date.now() - entry.at >= ttlMs && !entry.pending) {
    entry.pending = load()
      .then((value) => {
        entry.value = value;
        entry.error = undefined;
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (message !== entry.error) console.error(`[memo] ${key}: ${message}`); // once per new error, not every poll
        entry.error = message;
      })
      .finally(() => {
        entry.at = Date.now();
        entry.pending = undefined;
      });
  }
  // Wait when there is nothing to serve yet, or when the caller asked for a fresh value (ttl 0).
  if ((entry.value === undefined || ttlMs === 0) && entry.pending) await entry.pending;
  return { value: entry.value, error: entry.error, at: entry.at ? new Date(entry.at).toISOString() : undefined };
}

/** Drop a cached value, so the next call loads afresh. */
export function forget(key: string): void {
  entries.delete(key);
}
