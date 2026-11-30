import { describe, it, expect } from "vitest";
import { MemoryRepo } from "@/db/memory";
import { shadowReplay, type ReplayArgs } from "@/lib/stake-replay";
import type { EventRead, StakeEvent } from "@/lib/stake-events";

// 11-30 (Kimi stake-replay scope, tests d-g, i): SHADOW: replay, compare, record; never book.
const SP = 1_146_000_000n;
const evt = (signature: string, ts: number, kind: StakeEvent["kind"], shares: bigint): StakeEvent => ({ signature, ts, kind, shares, amountRaw: 0n, sharePrice: SP, user: "U", userStake: "P", stakeConfig: "C" });

/** A fake history: the reader returns events after the cursor (or after genesis), oldest first, at most maxTxs transactions. */
/** The account's history always starts with the stake behind the joined snapshot (1,000 shares, the user's own). */
function history(later: StakeEvent[], sameSecond = false) {
  const evs = [evt("join0", 0, "Staked", 1_000n), ...later];
  const reads: { cursor: string | null; max: number }[] = [];
  const readEvents: ReplayArgs["readEvents"] = async (_u, after, max) => {
    reads.push({ cursor: after.cursor, max });
    const sigs = [...new Set(evs.map((e) => e.signature))];
    const start = after.cursor ? sigs.indexOf(after.cursor) + 1 : 0;
    const take = sigs.slice(start, start + max);
    const r: EventRead = { events: evs.filter((e) => take.includes(e.signature)), cursor: take.length ? { signature: take.at(-1)!, ts: evs.find((e) => e.signature === take.at(-1))!.ts } : null, txsRead: take.length, backlog: sigs.length - start - take.length, sameSecondAsGenesis: sameSecond && !after.cursor };
    return r;
  };
  return { readEvents, reads };
}
async function user(joined = 1_000n) {
  const repo = new MemoryRepo();
  await repo.upsertUser({ seedVaultPubkey: "U", sgtMint: "M", skrName: null });
  await repo.setJoinedPosition("U", { shares: joined, sharePrice: SP });
  return repo;
}
const at = (shares: bigint) => async () => ({ shares, stakedRaw: 0n, unstakingRaw: 0n, unstakeTs: null });
const args = (repo: MemoryRepo, h: ReturnType<typeof history>, shares: bigint, o: Partial<ReplayArgs> = {}): ReplayArgs =>
  ({ repo, deadlineMs: Date.now() + 60_000, concurrency: 2, maxTxsPerUser: 100, maxTxsPerRun: 1_000, readEvents: h.readEvents, readPosition: at(shares), ...o });

describe("shadow replay", () => {
  it("g + i: own stakes and unstakes the ledger already holds replay EXACT to the chain; summary counts; nothing booked", async () => {
    const repo = await user();
    await repo.addStakeAdjustment({ userPubkey: "U", kind: "own_stake", sharesDelta: 500n, amountRaw: 0n, sharePrice: SP });
    const before = { adj: (await repo.listStakeAdjustments("U")).length, w: (await repo.listWithdrawals("U", 9)).length };
    const s = await shadowReplay(args(repo, history([evt("a", 10, "Staked", 700n), evt("b", 20, "Unstaked", 200n)]), 1_500n));
    expect(s).toMatchObject({ checked: 1, exact: 1, mismatched: [], unreadable: 0, backlog: 0, txs: 3 });
    expect({ adj: (await repo.listStakeAdjustments("U")).length, w: (await repo.listWithdrawals("U", 9)).length }).toEqual(before);
  });

  it("d: a cancel restores shares; a withdraw moves none", async () => {
    const repo = await user();
    await repo.addStakeAdjustment({ userPubkey: "U", kind: "own_stake", sharesDelta: 0n, amountRaw: 0n, sharePrice: SP });
    const s = await shadowReplay(args(repo, history([evt("a", 1, "Unstaked", 300n), evt("b", 2, "UnstakeCancelled", 300n), evt("c", 3, "Withdrawn", 0n)]), 1_000n));
    expect(s).toMatchObject({ checked: 1, exact: 1, mismatched: [] });
  });

  it("a Sprouts planting's stake is attributed to Sprouts by its signature; an unbooked own stake shows as an own mismatch", async () => {
    const repo = await user();
    const p = await repo.insertPlanting({ userPubkey: "U", walletPubkey: "W", signature: "plant1", usdcPulledCents: 100, networkFeeCents: 0, status: "confirmed", aiLine: null }, []);
    await repo.setPlantingShares(p.id, { before: 0n, after: 400n, minted: 400n });
    // the ledger has the planting but not a 50,000-share own stake (beyond dust)
    const s = await shadowReplay(args(repo, history([evt("plant1", 1, "Staked", 400n), evt("own1", 2, "Staked", 50_000n)]), 51_400n));
    expect(s.exact).toBe(1);
    expect(s.mismatched).toEqual([{ user: "U…U", chain: "0", own: "50000", sprouts: "0" }]);
  });

  it("g: a chain that disagrees with the replay is a mismatch even by one share (exact, no dust)", async () => {
    const repo = await user();
    const s = await shadowReplay(args(repo, history([]), 1_001n));
    expect(s).toMatchObject({ checked: 1, exact: 0, mismatched: [{ user: "U…U", chain: "1", own: "0", sprouts: "0" }] });
  });

  it("f: a capped run leaves a backlog (no compare) and the next run resumes from the cursor, never re-reading", async () => {
    const repo = await user();
    await repo.addStakeAdjustment({ userPubkey: "U", kind: "own_stake", sharesDelta: 300n, amountRaw: 0n, sharePrice: SP });
    const h = history([evt("a", 1, "Staked", 100n), evt("b", 2, "Staked", 100n), evt("c", 3, "Staked", 100n)]);
    const first = await shadowReplay(args(repo, h, 1_300n, { maxTxsPerUser: 2 }));
    expect(first).toMatchObject({ checked: 0, backlog: 1, txs: 2 });
    expect(repo.stakeReplays.get("U")).toMatchObject({ cursorSignature: "a", replayShares: 1_100n });
    const second = await shadowReplay(args(repo, h, 1_300n, { maxTxsPerUser: 2 }));
    expect(second).toMatchObject({ checked: 1, exact: 1, backlog: 0, txs: 2 });
    expect(h.reads.map((r) => r.cursor)).toEqual([null, "a"]);
  });

  it("e (11-30 dry run): the WHOLE history is replayed, so a joined snapshot of 0 with stakes before the join still matches (Gk4L)", async () => {
    const repo = await user(0n);
    // the ledger booked the pre-join stake as an own_stake adjustment the day after the join
    await repo.addStakeAdjustment({ userPubkey: "U", kind: "own_stake", sharesDelta: 1_000n, amountRaw: 0n, sharePrice: SP });
    const s = await shadowReplay(args(repo, history([]), 1_000n));
    expect(s).toMatchObject({ checked: 1, exact: 1, mismatched: [] });
  });

  it("a planting older than the user row (52vz) is still Sprouts', by its signature", async () => {
    const repo = await user(0n);
    const p = await repo.insertPlanting({ userPubkey: "U", walletPubkey: "W", signature: "join0", usdcPulledCents: 100, networkFeeCents: 0, status: "confirmed", aiLine: null }, []);
    await repo.setPlantingShares(p.id, { before: 0n, after: 1_000n, minted: 1_000n });
    expect(await shadowReplay(args(repo, history([]), 1_000n))).toMatchObject({ checked: 1, exact: 1, mismatched: [] });
  });

  it("an unreadable history changes no state; past the deadline or the run budget no user is started", async () => {
    const repo = await user();
    const s = await shadowReplay(args(repo, { readEvents: async () => null, reads: [] }, 1_000n));
    expect(s.unreadable).toBe(1);
    expect(repo.stakeReplays.size).toBe(0);
    expect((await shadowReplay(args(repo, history([]), 1_000n, { deadlineMs: Date.now() - 1 }))).notStarted).toBe(1);
    expect((await shadowReplay(args(repo, history([]), 1_000n, { maxTxsPerRun: 0 }))).notStarted).toBe(1);
  });
});
