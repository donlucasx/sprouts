import { describe, it, expect } from "vitest";
import { MemoryRepo } from "@/db/memory";
import { autoBookNoTrace, missKey } from "@/lib/swap-check";

// 11-29 (Helius outage; Kimi scope (b)/(c)): only no_trace misses with a row are booked; nothing starts past the stop time.
const row = (sig: string, cents: number) => ({ signature: sig, walletPubkey: "W", ts: new Date(0), inMint: "A", inAmount: "1", outMint: "B", outAmount: "1", usdSizeCents: 100, class: "swap", roundupCents: cents }) as never;
const miss = (sig: string, reason: string) => ({ wallet: "W…x", sig, ts: "t", roundupCents: 1, reason });
describe("autoBookNoTrace", () => {
  it("books only no_trace misses that have a row; refused/unpriced/unknown never", async () => {
    const repo = new MemoryRepo();
    const rows = new Map([[missKey("W…x", "a"), row("aFULL", 10)], [missKey("W…x", "b"), row("bFULL", 20)], [missKey("W…x", "c"), row("cFULL", 30)], [missKey("W…x", "d"), row("dFULL", 40)]]);
    const r = await autoBookNoTrace({ repo, rows, stopAtMs: Number.MAX_SAFE_INTEGER, missed: [miss("a", "no_trace"), miss("b", "refused:too_old"), miss("c", "unpriced"), miss("d", "unknown"), miss("e", "no_trace")] });
    expect([...repo.swaps.keys()]).toEqual(["aFULL"]);
    expect(r.summary).toEqual({ n: 1, cents: 10, skipped: 0, leftForNextRun: 0 });
  });
  it("past the stop time nothing more starts; the rest is left for the next run", async () => {
    const repo = new MemoryRepo();
    const rows = new Map([[missKey("W…x", "a"), row("aFULL", 10)], [missKey("W…x", "b"), row("bFULL", 20)]]);
    const r = await autoBookNoTrace({ repo, rows, stopAtMs: 100, clock: () => 200, missed: [miss("a", "no_trace"), miss("b", "no_trace")] });
    expect(repo.swaps.size).toBe(0);
    expect(r.summary.leftForNextRun).toBe(2);
  });
});
