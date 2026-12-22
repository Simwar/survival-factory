// The factory's state: who is here now (it sets the vote threshold), the votes, the decisions,
// and saved copies of what it shows. Redis when REDIS_URL is set (the blueprint's `redis` knowledge store),
// memory otherwise.
import { RedisClient } from "bun";
import type { Viewer } from "./identity";

// People count toward the vote threshold while their page is open: it calls the factory every few seconds,
// and a background tab at least once a minute. So the threshold falls within minutes when people leave.
const ACTIVE_MINUTES = Math.max(1, Number(process.env.ACTIVE_MINUTES || 10));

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
  /** Older decisions only: the admin's name. No longer stored, so the page never shows it. */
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
  // For predictions and flags.
  hgetall(key: string): Promise<Record<string, string>>;
  hset(key: string, field: string, value: string): Promise<void>;
  /** Adds to a member's score in a sorted set, and returns the new score. */
  zincrby(key: string, by: number, member: string): Promise<number>;
  /** The top `n` members, highest score first. */
  ztop(key: string, n: number): Promise<[string, number][]>;
  /** A member's score and 0-based rank, highest first, or null when it has none. */
  zstanding(key: string, member: string): Promise<{ score: number; rank: number } | null>;
  /** Adds 1 to a counter that expires `ttlSec` after it was created, and returns the new count. */
  bump(key: string, ttlSec: number): Promise<number>;
  /** Forget everything: a fresh start (src/reset.ts). */
  flush(): Promise<void>;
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
  async hgetall(key: string) {
    return Object.fromEntries(this.hashes.get(key) ?? []);
  }
  async hset(key: string, field: string, value: string) {
    const h = this.hashes.get(key) ?? new Map<string, string>();
    h.set(field, value);
    this.hashes.set(key, h);
  }
  private zsets = new Map<string, Map<string, number>>();
  async zincrby(key: string, by: number, member: string) {
    const z = this.zsets.get(key) ?? new Map<string, number>();
    const score = (z.get(member) ?? 0) + by;
    z.set(member, score);
    this.zsets.set(key, z);
    return score;
  }
  private sorted(key: string): [string, number][] {
    return [...(this.zsets.get(key) ?? new Map<string, number>())].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }
  async ztop(key: string, n: number) {
    return this.sorted(key).slice(0, n);
  }
  async zstanding(key: string, member: string) {
    const all = this.sorted(key);
    const rank = all.findIndex(([m]) => m === member);
    return rank < 0 ? null : { score: all[rank]![1], rank };
  }
  private counters = new Map<string, { n: number; until: number }>();
  async bump(key: string, ttlSec: number) {
    const now = Date.now();
    const c = this.counters.get(key);
    const next = c && c.until > now ? { n: c.n + 1, until: c.until } : { n: 1, until: now + ttlSec * 1000 };
    this.counters.set(key, next);
    return next.n;
  }
  async flush() {
    for (const m of [this.seen, this.kv, this.hashes, this.zsets, this.counters]) m.clear();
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
  async hgetall(key: string) {
    return Object.fromEntries(pairs(await this.r.send("HGETALL", [key])));
  }
  async hset(key: string, field: string, value: string) {
    await this.r.send("HSET", [key, field, value]);
  }
  async zincrby(key: string, by: number, member: string) {
    return Number(await this.r.send("ZINCRBY", [key, String(by), member]));
  }
  async ztop(key: string, n: number) {
    return pairs(await this.r.send("ZREVRANGE", [key, "0", String(n - 1), "WITHSCORES"])).map(([m, s]) => [m, Number(s)] as [string, number]);
  }
  async zstanding(key: string, member: string) {
    const [score, rank] = await Promise.all([this.r.send("ZSCORE", [key, member]), this.r.send("ZREVRANK", [key, member])]);
    return score == null || rank == null ? null : { score: Number(score), rank: Number(rank) };
  }
  async bump(key: string, ttlSec: number) {
    const n = Number(await this.r.send("INCR", [key]));
    if (n === 1) await this.r.send("EXPIRE", [key, String(ttlSec)]);
    return n;
  }
  async flush() {
    // The blueprint's redis store is the factory's alone.
    await this.r.send("FLUSHDB", []);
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

/** Forget everything, and who was seen when. */
export async function flushStore(): Promise<void> {
  await db.flush();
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

/** People seen in the last ACTIVE_MINUTES minutes. */
export function activePeople(): Promise<Person[]> {
  return db.active(Date.now() - ACTIVE_MINUTES * 60_000);
}

// However few people are around, one account alone never passes a proposal: a Ship it merges code into the
// bot. Admins can still pass anything.
export const MIN_YES_VOTES = Math.max(1, Number(process.env.MIN_YES_VOTES || 2));

/** Votes a proposal needs: half the people here, rounded down, and at least MIN_YES_VOTES. */
export function threshold(active: number): number {
  return Math.max(MIN_YES_VOTES, Math.floor(active / 2));
}

/** A proposal passes when it has the threshold's yes votes and more yes than no. */
export function passes(yes: number, no: number, needed: number): boolean {
  return yes >= needed && yes > no;
}

export { ACTIVE_MINUTES };
