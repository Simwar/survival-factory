// The factory's state: who has been here recently (it sets the vote threshold) and, later, the votes.
// Redis when REDIS_URL is set (the blueprint's `redis` knowledge store), memory otherwise.
import { RedisClient } from "bun";
import type { Viewer } from "./identity";

const ACTIVE_DAYS = Number(process.env.ACTIVE_DAYS || 7);
const DAY_MS = 24 * 3600_000;

export interface Person {
  id: string;
  name?: string;
  email?: string;
  lastSeen: string;
}

interface Backend {
  touch(v: Viewer, now: number): Promise<void>;
  active(since: number): Promise<Person[]>;
}

class MemoryBackend implements Backend {
  private seen = new Map<string, { v: Viewer; at: number }>();
  async touch(v: Viewer, now: number) {
    this.seen.set(v.id, { v, at: now });
  }
  async active(since: number) {
    return [...this.seen.values()]
      .filter((s) => s.at >= since)
      .map((s) => ({ id: s.v.id, name: s.v.name, email: s.v.email, lastSeen: new Date(s.at).toISOString() }));
  }
}

class RedisBackend implements Backend {
  constructor(private r: RedisClient) {}
  async touch(v: Viewer, now: number) {
    await this.r.send("ZADD", ["people:seen", String(now), v.id]);
    await this.r.send("HSET", [`person:${v.id}`, "name", v.name ?? "", "email", v.email ?? ""]);
  }
  async active(since: number) {
    const reply = (await this.r.send("ZRANGEBYSCORE", ["people:seen", String(since), "+inf", "WITHSCORES"])) as unknown[];
    // RESP3 answers [[member, score], ...]; RESP2 answers [member, score, ...].
    const pairs = Array.isArray(reply[0])
      ? (reply as [string, number | string][])
      : reply.flatMap((x, i, all) => (i % 2 ? [] : [[String(x), all[i + 1] as string] as [string, string]]));
    const out: Person[] = [];
    for (const [id, score] of pairs) {
      const [name, email] = (await this.r.send("HMGET", [`person:${id}`, "name", "email"])) as (string | null)[];
      out.push({ id, name: name || undefined, email: email || undefined, lastSeen: new Date(Number(score)).toISOString() });
    }
    return out;
  }
}

const backend: Backend = process.env.REDIS_URL ? new RedisBackend(new RedisClient(process.env.REDIS_URL)) : new MemoryBackend();
export const storeKind = process.env.REDIS_URL ? "redis" : "memory";

const lastTouch = new Map<string, number>();

/** Record that someone is here, at most once a minute per person. */
export async function touch(v: Viewer): Promise<void> {
  const now = Date.now();
  if (now - (lastTouch.get(v.id) ?? 0) < 60_000) return;
  lastTouch.set(v.id, now);
  try {
    await backend.touch(v, now);
  } catch (err) {
    lastTouch.delete(v.id);
    console.error(`[store] touch: ${err instanceof Error ? err.message : err}`);
  }
}

/** People seen in the last ACTIVE_DAYS days. */
export function activePeople(): Promise<Person[]> {
  return backend.active(Date.now() - ACTIVE_DAYS * DAY_MS);
}

/** Votes a proposal needs: half the active people, rounded down, and at least one. */
export function threshold(active: number): number {
  return Math.max(1, Math.floor(active / 2));
}

export { ACTIVE_DAYS };
