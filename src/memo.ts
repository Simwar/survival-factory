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
        entry.error = err instanceof Error ? err.message : String(err);
        console.error(`[memo] ${key}: ${entry.error}`);
      })
      .finally(() => {
        entry.at = Date.now();
        entry.pending = undefined;
      });
  }
  // Wait only when there is nothing to serve yet.
  if (entry.value === undefined && entry.pending) await entry.pending;
  return { value: entry.value, error: entry.error, at: entry.at ? new Date(entry.at).toISOString() : undefined };
}
