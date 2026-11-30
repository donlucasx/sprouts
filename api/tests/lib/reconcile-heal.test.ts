import { describe, it, expect } from "vitest";
import { MemoryRepo } from "@/db/memory";
import { reconcileOwnStakes, expectedShares } from "@/lib/reconcile";
import type { WalletUnstakeProof } from "@/lib/stake-proof";

// 11-30 (Kimi share-gap scope C): "fewer shares, nothing unstaking" is healed only on the chain's proof of a withdrawn wallet unstake.
const SP = 1_146_000_000n;
const LATER = new Date(Date.now() + 3_600_000);
const JOINED = 10_000_000_000n;
const nowS = () => Math.floor(Date.now() / 1000);

function chain(shares: bigint, proofs: WalletUnstakeProof[] | null, seen?: number[]) {
  return {
    readPosition: async () => ({ shares, stakedRaw: 0n, unstakingRaw: 0n, unstakeTs: null }),
    sharePrice: async () => SP, finalized: async () => true,
    walletUnstakes: async (_u: string, sinceS: number) => { seen?.push(sinceS); return proofs; },
  };
}
const proof = (sig: string, shares: bigint, dt: number, withdrawn = true): WalletUnstakeProof =>
  ({ unstakeSignature: sig, shares, ts: nowS() + dt, withdrawSignature: withdrawn ? `w-${sig}` : null, withdrawnRaw: withdrawn ? 999n : null });

async function joinedUser(key = "U") {
  const repo = new MemoryRepo();
  await repo.upsertUser({ seedVaultPubkey: key, sgtMint: `M${key}`, skrName: null });
  await repo.setJoinedPosition(key, { shares: JOINED, sharePrice: SP });
  return repo;
}
const expectedOf = async (repo: MemoryRepo, key = "U") =>
  expectedShares((await repo.getUser(key))!.joinedShares, await repo.listConfirmedPlantings(key), await repo.listWithdrawals(key, 100), await repo.listStakeAdjustments(key));

describe("healing a wallet unstake already withdrawn (scope C)", () => {
  it("books the proven unstake exactly: a closed wallet row carrying its signature, an own_unstake of its shares; the ledger matches the chain", async () => {
    const repo = await joinedUser();
    const r = await reconcileOwnStakes({ repo, now: LATER, chain: chain(1_000_000_000n, [proof("UNST1", 9_000_000_000n, 60)]) });
    expect(r.healed).toEqual(["U"]);
    expect(r.deferred).toEqual([]);
    const [w] = await repo.listWithdrawals("U", 5);
    expect(w).toMatchObject({ source: "wallet", unstakeSignature: "UNST1", sharesUnstaked: 9_000_000_000n, withdrawSignature: "w-UNST1", amountOutRaw: 999n });
    const adj = await repo.listStakeAdjustments("U");
    expect(adj.map((x) => [x.kind, x.sharesDelta])).toEqual([["own_unstake", -9_000_000_000n]]);
    expect(await expectedOf(repo)).toBe(1_000_000_000n);
  });

  it("is idempotent: a second run books nothing and defers no one", async () => {
    const repo = await joinedUser();
    const c = chain(1_000_000_000n, [proof("UNST1", 9_000_000_000n, 60)]);
    await reconcileOwnStakes({ repo, now: LATER, chain: c });
    const again = await reconcileOwnStakes({ repo, now: LATER, chain: c });
    expect(again).toEqual({ adjusted: [], skipped: [], deferred: [] });
    expect((await repo.listWithdrawals("U", 5)).length).toBe(1);
    expect((await repo.listStakeAdjustments("U")).length).toBe(1);
  });

  it("own stakes made after the unstake (the drop is smaller than the proof) are booked as own_stake, never as a smaller unstake", async () => {
    const repo = await joinedUser();
    // joined 10e9, unstaked 9e9, then staked 0.5e9 from the wallet: 1.5e9 on chain, a drop of 8.5e9
    await reconcileOwnStakes({ repo, now: LATER, chain: chain(1_500_000_000n, [proof("UNST1", 9_000_000_000n, 60)]) });
    const adj = await repo.listStakeAdjustments("U");
    expect(adj.map((x) => [x.kind, x.sharesDelta])).toEqual([["own_unstake", -9_000_000_000n], ["own_stake", 500_000_000n]]);
    expect(await expectedOf(repo)).toBe(1_500_000_000n);
  });

  it("a proof that does not cover the whole drop books nothing and defers", async () => {
    const repo = await joinedUser();
    const r = await reconcileOwnStakes({ repo, now: LATER, chain: chain(1_000_000_000n, [proof("UNST1", 4_000_000_000n, 60)]) });
    expect(r.deferred).toEqual(["U"]);
    expect(await repo.listWithdrawals("U", 5)).toEqual([]);
    expect(await repo.listStakeAdjustments("U")).toEqual([]);
  });

  it("an unstake not followed by a withdraw, no proof, or an unreadable history: nothing booked, deferred", async () => {
    for (const p of [[proof("UNST1", 9_000_000_000n, 60, false)], [], null]) {
      const repo = await joinedUser();
      const r = await reconcileOwnStakes({ repo, now: LATER, chain: chain(1_000_000_000n, p) });
      expect(r.deferred).toEqual(["U"]);
      expect(await repo.listStakeAdjustments("U")).toEqual([]);
    }
  });

  it("two withdrawn unstakes are booked as two rows, fruit first in time order", async () => {
    const repo = await joinedUser();
    await reconcileOwnStakes({ repo, now: LATER, chain: chain(1_000_000_000n, [proof("UNST2", 4_000_000_000n, 120), proof("UNST1", 5_000_000_000n, 60)]) });
    const rows = (await repo.listWithdrawals("U", 5)).sort((a, b) => a.unstakeTs.getTime() - b.unstakeTs.getTime());
    expect(rows.map((w) => [w.unstakeSignature, w.sharesUnstaked])).toEqual([["UNST1", 5_000_000_000n], ["UNST2", 4_000_000_000n]]);
    expect(await expectedOf(repo)).toBe(1_000_000_000n);
  });

  it("an unstake before the last booked wallet unstake is never booked again (the window starts at that booking)", async () => {
    const repo = await joinedUser();
    // The cooldown path booked a 2e9 wallet unstake (row without a signature) at its run time.
    await reconcileOwnStakes({ repo, now: LATER, chain: { readPosition: async () => ({ shares: 8_000_000_000n, stakedRaw: 0n, unstakingRaw: 2_292_000_000n, unstakeTs: 1n }), sharePrice: async () => SP, finalized: async () => true } });
    const bookedAt = Math.floor((await repo.listStakeAdjustments("U"))[0].ts.getTime() / 1000);
    // Later the chain shows 1e9: a NEW 7e9 unstake withdrawn, plus the old 2e9 unstake still in the history before the booking.
    const seen: number[] = [];
    const r = await reconcileOwnStakes({ repo, now: LATER, chain: chain(1_000_000_000n, [proof("OLD", 2_000_000_000n, -60), proof("NEW", 7_000_000_000n, 60)], seen) });
    expect(seen[0]).toBeGreaterThanOrEqual(bookedAt);
    expect(r.healed).toEqual(["U"]);
    expect((await repo.listWithdrawals("U", 5)).map((w) => w.unstakeSignature).sort()).toEqual(["NEW", null]);
    expect(await expectedOf(repo)).toBe(1_000_000_000n);
  });

  it("without a proof reader (older chain object) the old rule stands: deferred", async () => {
    const repo = await joinedUser();
    const r = await reconcileOwnStakes({ repo, now: LATER, chain: { readPosition: async () => ({ shares: 1_000_000_000n, stakedRaw: 0n, unstakingRaw: 0n, unstakeTs: null }), sharePrice: async () => SP, finalized: async () => true } });
    expect(r.deferred).toEqual(["U"]);
  });
});

describe("the worker pool (scope B)", () => {
  it("8 workers over 40 users book exactly what one worker books, each user once", async () => {
    const make = async () => {
      const repo = new MemoryRepo();
      for (let i = 0; i < 40; i++) {
        await repo.upsertUser({ seedVaultPubkey: `U${i}`, sgtMint: `M${i}`, skrName: null });
        await repo.setJoinedPosition(`U${i}`, { shares: 1_000_000_000n, sharePrice: SP });
      }
      return repo;
    };
    const c = { readPosition: async (u: string) => { await new Promise((r) => setTimeout(r, Number(u.slice(1)) % 3)); return { shares: 1_000_000_000n + BigInt(u.slice(1)) * 100_000_000n, stakedRaw: 0n, unstakingRaw: 0n, unstakeTs: null }; }, sharePrice: async () => SP, finalized: async () => true };
    const one = await make(), many = await make();
    const r1 = await reconcileOwnStakes({ repo: one, now: LATER, chain: c });
    const r8 = await reconcileOwnStakes({ repo: many, now: LATER, chain: c, concurrency: 8 });
    expect([...r8.adjusted].sort()).toEqual([...r1.adjusted].sort());
    expect(new Set(r8.adjusted).size).toBe(r8.adjusted.length);
    for (let i = 0; i < 40; i++) expect(await many.listStakeAdjustments(`U${i}`)).toHaveLength(i === 0 ? 0 : 1);
  });

  it("the pool still starts no user past the deadline: they are deferred, none booked", async () => {
    const repo = new MemoryRepo();
    for (let i = 0; i < 20; i++) { await repo.upsertUser({ seedVaultPubkey: `U${i}`, sgtMint: `M${i}`, skrName: null }); await repo.setJoinedPosition(`U${i}`, { shares: 0n, sharePrice: SP }); }
    const r = await reconcileOwnStakes({ repo, now: LATER, deadlineMs: Date.now() - 1, concurrency: 8, chain: { readPosition: async () => ({ shares: 5_000_000_000n, stakedRaw: 0n, unstakingRaw: 0n, unstakeTs: null }), sharePrice: async () => SP, finalized: async () => true } });
    expect(r.deferred).toHaveLength(20);
    expect(r.adjusted).toEqual([]);
  });
});
