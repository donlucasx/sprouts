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
