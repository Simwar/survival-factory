// The factory's state: who has been here recently (it sets the vote threshold), the votes, the decisions,
// and saved copies of what it shows. Redis when REDIS_URL is set (the blueprint's `redis` knowledge store),
// memory otherwise.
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

export type Vote = "yes" | "no";

export interface Decision {
  outcome: "passed" | "rejected";
  by: "vote" | "admin";
  /** The admin's name, when an admin decided. */
  actor?: string;
  yes: number;
  no: number;
  threshold: number;
  active: number;
  at: string;
  /** For a pull request: the commit the vote approved. Another commit before it ships resets the vote. */
  sha?: string;
  /** Whether GitHub has done it: labeled, merged or closed. */
  /** acting: GitHub is being updated. queued: on the release train (pull requests). */
  status: "acting" | "queued" | "done" | "failed";
  error?: string;
}

interface Backend {
  touch(v: Viewer, now: number): Promise<void>;
  active(since: number): Promise<Person[]>;
  votes(key: string): Promise<Record<string, Vote>>;
  setVote(key: string, userId: string, vote: Vote | null): Promise<void>;
  decision(key: string): Promise<Decision | null>;
  /** Store the decision only if there is none yet. True when this call stored it. */
  claim(key: string, d: Decision): Promise<boolean>;
  putDecision(key: string, d: Decision): Promise<void>;
  getJSON<T>(key: string): Promise<T | null>;
  setJSON(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
}

class MemoryBackend implements Backend {
  private seen = new Map<string, { v: Viewer; at: number }>();
  private kv = new Map<string, string>();
  private hashes = new Map<string, Map<string, string>>();
  async touch(v: Viewer, now: number) {
    this.seen.set(v.id, { v, at: now });
  }
  async active(since: number) {
    return [...this.seen.values()]
      .filter((s) => s.at >= since)
      .map((s) => ({ id: s.v.id, name: s.v.name, email: s.v.email, lastSeen: new Date(s.at).toISOString() }));
  }
  async votes(key: string) {
    return Object.fromEntries(this.hashes.get(`votes:${key}`) ?? []) as Record<string, Vote>;
  }
  async setVote(key: string, userId: string, vote: Vote | null) {
    const h = this.hashes.get(`votes:${key}`) ?? new Map<string, string>();
    if (vote) h.set(userId, vote);
    else h.delete(userId);
    this.hashes.set(`votes:${key}`, h);
  }
  async decision(key: string) {
    return this.getJSON<Decision>(`decision:${key}`);
  }
  async claim(key: string, d: Decision) {
    if (this.kv.has(`decision:${key}`)) return false;
    this.kv.set(`decision:${key}`, JSON.stringify(d));
    return true;
  }
  async putDecision(key: string, d: Decision) {
    this.kv.set(`decision:${key}`, JSON.stringify(d));
  }
  async getJSON<T>(key: string) {
    const s = this.kv.get(key);
    return s ? (JSON.parse(s) as T) : null;
  }
  async setJSON(key: string, value: unknown) {
    this.kv.set(key, JSON.stringify(value));
  }
  async del(key: string) {
    this.kv.delete(key);
    this.hashes.delete(key);
  }
}

// RESP3 answers maps as objects and pairs as [[a, b], ...]; RESP2 answers flat arrays. Accept all three.
function pairs(reply: unknown): [string, string][] {
  if (!reply) return [];
  if (!Array.isArray(reply)) return Object.entries(reply as Record<string, unknown>).map(([k, v]) => [k, String(v)]);
  if (Array.isArray(reply[0])) return (reply as unknown[][]).map(([k, v]) => [String(k), String(v)]);
  const out: [string, string][] = [];
  for (let i = 0; i + 1 < reply.length; i += 2) out.push([String(reply[i]), String(reply[i + 1])]);
  return out;
}

class RedisBackend implements Backend {
  constructor(private r: RedisClient) {}
  async touch(v: Viewer, now: number) {
    await this.r.send("ZADD", ["people:seen", String(now), v.id]);
    await this.r.send("HSET", [`person:${v.id}`, "name", v.name ?? "", "email", v.email ?? ""]);
  }
  async active(since: number) {
    const seen = pairs(await this.r.send("ZRANGEBYSCORE", ["people:seen", String(since), "+inf", "WITHSCORES"]));
    const out: Person[] = [];
    for (const [id, score] of seen) {
      const [name, email] = (await this.r.send("HMGET", [`person:${id}`, "name", "email"])) as (string | null)[];
      out.push({ id, name: name || undefined, email: email || undefined, lastSeen: new Date(Number(score)).toISOString() });
    }
    return out;
  }
  async votes(key: string) {
    return Object.fromEntries(pairs(await this.r.send("HGETALL", [`votes:${key}`]))) as Record<string, Vote>;
  }
  async setVote(key: string, userId: string, vote: Vote | null) {
    if (vote) await this.r.send("HSET", [`votes:${key}`, userId, vote]);
    else await this.r.send("HDEL", [`votes:${key}`, userId]);
  }
  async decision(key: string) {
    return this.getJSON<Decision>(`decision:${key}`);
  }
  async claim(key: string, d: Decision) {
    return (await this.r.send("SET", [`decision:${key}`, JSON.stringify(d), "NX"])) === "OK";
  }
  async putDecision(key: string, d: Decision) {
    await this.r.send("SET", [`decision:${key}`, JSON.stringify(d)]);
  }
  async getJSON<T>(key: string) {
    const s = (await this.r.send("GET", [key])) as string | null;
    return s ? (JSON.parse(s) as T) : null;
  }
  async setJSON(key: string, value: unknown) {
    await this.r.send("SET", [key, JSON.stringify(value)]);
  }
  async del(key: string) {
    await this.r.send("DEL", [key]);
  }
}

export let db: Backend = process.env.REDIS_URL ? new RedisBackend(new RedisClient(process.env.REDIS_URL)) : new MemoryBackend();
export const storeKind = process.env.REDIS_URL ? "redis" : "memory";

const lastTouch = new Map<string, number>();

/** Tests only: start the in-memory store afresh. */
export function resetMemoryStore(): void {
  if (!(db instanceof MemoryBackend)) throw new Error("only the in-memory store can be reset");
  db = new MemoryBackend();
  lastTouch.clear();
}

/** Record that someone is here, at most once a minute per person. */
export async function touch(v: Viewer): Promise<void> {
  const now = Date.now();
  if (now - (lastTouch.get(v.id) ?? 0) < 60_000) return;
  lastTouch.set(v.id, now);
  try {
    await db.touch(v, now);
  } catch (err) {
    lastTouch.delete(v.id);
    console.error(`[store] touch: ${err instanceof Error ? err.message : err}`);
  }
}

/** People seen in the last ACTIVE_DAYS days. */
export function activePeople(): Promise<Person[]> {
  return db.active(Date.now() - ACTIVE_DAYS * DAY_MS);
}

/** Votes a proposal needs: half the active people, rounded down, and at least one. */
export function threshold(active: number): number {
  return Math.max(1, Math.floor(active / 2));
}

/** A proposal passes when it has the threshold's yes votes and more yes than no. */
export function passes(yes: number, no: number, needed: number): boolean {
  return yes >= needed && yes > no;
}

export { ACTIVE_DAYS };
