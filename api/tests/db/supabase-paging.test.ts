import { describe, it, expect } from "vitest";
import { SupabaseRepo } from "@/db/supabase";

// 11-30 (Kimi share-gap scope A): PostgREST answers at most 1000 rows; listUsers stopped at 1000 of 1791 users.
function fakeClient(total: number, calls: [number, number][]) {
  const rows = Array.from({ length: total }, (_, i) => ({ seed_vault_pubkey: `U${i}`, sgt_mint: `M${i}`, skr_name: null, joined_shares: "0", joined_share_price: "0", created_at: new Date(i).toISOString(), status: "active", pubkey: `W${i}`, user_pubkey: `U${i}` }));
  const q: Record<string, unknown> = {};
  for (const m of ["select", "order", "eq"]) q[m] = () => q;
  q.range = (from: number, to: number) => { calls.push([from, to]); return Promise.resolve({ data: rows.slice(from, Math.min(to + 1, from + 1000)), error: null }); };
  return { from: () => q } as never;
}

describe("unbounded lists page past PostgREST's 1000-row cap", () => {
  it("listUsers returns all 2345 users in pages of 1000", async () => {
    const calls: [number, number][] = [];
    const repo = new SupabaseRepo(fakeClient(2345, calls));
    expect((await repo.listUsers()).length).toBe(2345);
    expect(calls).toEqual([[0, 999], [1000, 1999], [2000, 2999]]);
  });
  it("exactly 1000 rows reads one more (empty) page; fewer reads one", async () => {
    const c1: [number, number][] = [], c2: [number, number][] = [];
    expect((await new SupabaseRepo(fakeClient(1000, c1)).listUsers()).length).toBe(1000);
    expect(c1.length).toBe(2);
    expect((await new SupabaseRepo(fakeClient(7, c2)).listActiveWallets()).length).toBe(7);
    expect(c2.length).toBe(1);
  });
});

// 12-02 (app-wide audit 1.1, 1.4): the per-user and hot lists that stopped at 1000 rows.
function chainable(total: number, calls: [number, number][]) {
  const rows = Array.from({ length: total }, (_, i) => ({ signature: `S${i}`, wallet_pubkey: "W", user_pubkey: "U", roundup_cents: 0, ts: new Date(i).toISOString(), planting_id: null, id: `${i}`, status: "confirmed", cost_microcents: 2, unstake_ts: new Date(i).toISOString(), pubkey: `W${i}`, managed: true, allocation: {}, pins: {} }));
  const q: Record<string, unknown> = {};
  for (const m of ["select", "order", "eq", "is", "lt", "gte", "in"]) q[m] = () => q;
  q.range = (from: number, to: number) => { calls.push([from, to]); return Promise.resolve({ data: rows.slice(from, Math.min(to + 1, total)), error: null }); };
  q.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(res);   // partsBySwap: no parts
  return { from: () => q } as never;
}
describe("audit 1.1/1.4: lists past 1000 rows are read in full", () => {
  it("unplantedSwaps returns all 1,500 (0-cent ones included) in two pages", async () => {
    const calls: [number, number][] = [];
    expect((await new SupabaseRepo(chainable(1500, calls)).unplantedSwaps("W")).length).toBe(1500);
    expect(calls).toEqual([[0, 999], [1000, 1999]]);
  });
  it("listConfirmedPlantings without a limit reads all 2,100; with a limit stops at it", async () => {
    const c1: [number, number][] = [], c2: [number, number][] = [];
    expect((await new SupabaseRepo(chainable(2100, c1)).listConfirmedPlantings("U")).length).toBe(2100);
    expect((await new SupabaseRepo(chainable(2100, c2)).listConfirmedPlantings("U", 5)).length).toBe(5);
    expect(c2).toEqual([[0, 4]]);
  });
  it("listWithdrawals(user, 10_000) reads past 1000; watcherSpendMicrocents sums every row", async () => {
    const c: [number, number][] = [];
    expect((await new SupabaseRepo(chainable(1200, c)).listWithdrawals("U", 10_000)).length).toBe(1200);
    expect(await new SupabaseRepo(chainable(1500, [])).watcherSpendMicrocents(new Date(0))).toBe(3000);
  });
});
