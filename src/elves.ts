// Elves: the people in the workshop. Each gets a name made from fixed word lists, from their platform user ID,
// so leaderboards and counts never show anything a person typed (an account name could be anything).
import { createHash } from "node:crypto";

const FIRST = ["Twinkle", "Jingle", "Sparkle", "Frosty", "Snowy", "Merry", "Cocoa", "Tinsel", "Sugarplum", "Holly", "Pepper", "Glitter", "Cinnamon", "Starry", "Mistle", "Candy", "Ginger", "Velvet", "Maple", "Juniper"];
const LAST = ["Pinecone", "Snowdrop", "Mitten", "Bell", "Gumdrop", "Sprout", "Cookie", "Ribbon", "Icicle", "Sleigh", "Nutmeg", "Candle", "Snowflake", "Button", "Acorn", "Muffin", "Lantern", "Pudding", "Wreath", "Toffee"];

/** "Twinkle Pinecone 42": the same for the same person, always. */
export function elfName(id: string): string {
  const h = createHash("sha256").update(id).digest();
  return `${FIRST[h[0]! % FIRST.length]} ${LAST[h[1]! % LAST.length]} ${(h.readUInt16BE(2) % 99) + 1}`;
}

const WATCH_MS = 30_000;
const seen = new Map<string, number>();

/** Someone's page asked for the live state. */
export function watching(id: string): void {
  seen.set(id, Date.now());
}

/** People whose page polled in the last 30 seconds. */
export function watchers(): number {
  const since = Date.now() - WATCH_MS;
  for (const [id, at] of seen) if (at < since) seen.delete(id);
  return seen.size;
}
