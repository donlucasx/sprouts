// 12-03 (Supabase egress, Kimi scope 3): the me_rows wrapper answers every per-user read exactly as the table reads do.
import { describe, it, expect, beforeEach } from "vitest";
import { MemoryRepo } from "@/db/memory";
import { withMeRows, ME_EVENT_KINDS, ME_MAX, WRITES } from "@/db/me-rows";
import { PAUSE_EVENT_KINDS } from "@/domain/pause-cause";
import { REMINDER_EVENT_KINDS, REMINDER_EVENT_LIMIT } from "@/lib/reminder-facts";
import type { Repo } from "@/db/repo";

const U = "USER1";
const OTHER = "USER2";

async function seeded() {
  const repo = new MemoryRepo();
  for (const u of [U, OTHER]) await repo.upsertUser({ seedVaultPubkey: u, sgtMint: `M-${u}`, skrName: null });
  await repo.addWallet({ pubkey: "W1", userPubkey: U, delegationPda: "D1", dailyCapCents: 500 });
  await repo.addWallet({ pubkey: "W2", userPubkey: U, delegationPda: "D2", dailyCapCents: 300 });
  await repo.setWalletStatus("W2", "revoked");
  await repo.addWallet({ pubkey: "WO", userPubkey: OTHER, delegationPda: "DO", dailyCapCents: 500 });
  await repo.saveRules(U, { managed: true, stop: "balanced" });
  const leg = { asset: "SKR" as const, usdcInCents: 20, amountOutRaw: 9_007_199_254_740_993n, staked: true, feeAmountRaw: 5_500_000n, feeCents: 0, rateAtPlanting: null, venue: null };
  for (const [sig, ts] of [["p1", "2026-11-01T00:00:00Z"], ["p0", "2026-10-01T00:00:00Z"], ["p2", "2026-11-20T00:00:00Z"]] as const) {
    await repo.insertPlanting({ userPubkey: U, walletPubkey: "W1", signature: sig, usdcPulledCents: 23, networkFeeCents: 3, status: "confirmed", aiLine: null, ts: new Date(ts) }, [leg]);
  }
  await repo.insertPlanting({ userPubkey: U, walletPubkey: "W1", signature: "ps", usdcPulledCents: 23, networkFeeCents: 3, status: "sent", aiLine: null }, [leg]);
  await repo.insertPlanting({ userPubkey: OTHER, walletPubkey: "WO", signature: "po", usdcPulledCents: 23, networkFeeCents: 3, status: "confirmed", aiLine: null }, [leg]);
  for (let i = 0; i < 3; i++) await repo.insertWithdrawal({ userPubkey: U, asset: "SKR", source: "sprouts", unstakeSignature: `u${i}`, sharesUnstaked: 100n + BigInt(i), amountRaw: 114_600_000n, principalRaw: 0n });
  await repo.addStakeAdjustment({ userPubkey: U, kind: "own_stake", sharesDelta: 500n, amountRaw: 0n, sharePrice: 1_146_000_000n });
  for (const kind of ["withdraw_skipped", "paused_no_usdc", "resumed", "revoke_seen", "link_failed", "feedback_answer", "move_built", "wallet_linked", "topped_up"] as const) {
    await repo.addEvent({ userPubkey: U, walletPubkey: null, kind, detail: { k: kind } });
    await repo.addEvent({ userPubkey: OTHER, walletPubkey: null, kind, detail: { k: kind } });
  }
  const m = (await repo.insertMoveProposal({ userPubkey: U, asset: "USDC_LEND", fromVenue: "kamino_klend", toVenue: "jupiter_lend", receiptRaw: 1_661_072n, valueUsd: 2, fromAvg7Pct: 4, toAvg7Pct: 9, gain30dUsd: 0.5, costUsd: 0.01 }))!;
  await repo.transitionMoveProposal(m.id, "open", "done");
  await repo.insertMoveProposal({ userPubkey: U, asset: "USDC_LEND", fromVenue: "kamino_klend", toVenue: "jupiter_lend", receiptRaw: 1_000n, valueUsd: 2, fromAvg7Pct: 4, toAvg7Pct: 9, gain30dUsd: 0.5, costUsd: 0.01 });
  await repo.insertSwap({ signature: "s1", walletPubkey: "W1", ts: new Date("2026-11-30T00:00:00Z"), inMint: "a", inAmount: 1, outMint: "b", outAmount: 1, usdSizeCents: 80, class: "major", roundupCents: 20 });
  await repo.insertSwap({ signature: "s2", walletPubkey: "W2", ts: new Date("2026-12-01T00:00:00Z"), inMint: "a", inAmount: 1, outMint: "b", outAmount: 1, usdSizeCents: 80, class: "major", roundupCents: 20 });
  return repo;
}

/** Every per-user read the wrapper answers, as /api/me and its helpers call them, for both users. */
async function readAll(repo: Repo, ids: string[]) {
  const out: Record<string, unknown> = {};
  for (const u of [U, OTHER]) {
    out[`${u}:user`] = await repo.getUser(u);
    out[`${u}:rules`] = await repo.findRules(u);
    out[`${u}:wallets`] = await repo.listWalletsOf(u);
    out[`${u}:hasPlanted`] = await repo.hasPlanted(u);
    out[`${u}:plantings`] = await repo.listConfirmedPlantings(u);
    out[`${u}:plantings2`] = await repo.listConfirmedPlantings(u, 2);
    out[`${u}:withdrawals`] = await repo.listWithdrawals(u, 10_000);
    out[`${u}:withdrawals1`] = await repo.listWithdrawals(u, 1);
    out[`${u}:pending`] = await repo.pendingWithdrawal(u);
    out[`${u}:adjustments`] = await repo.listStakeAdjustments(u);
    out[`${u}:skipped`] = await repo.listEvents(u, ["withdraw_skipped"], 10_000);
    out[`${u}:pause`] = await repo.listEvents(u, [...PAUSE_EVENT_KINDS], 200);
    out[`${u}:revoke`] = await repo.listEvents(u, ["revoke_seen"], 50);
    out[`${u}:reminder`] = await repo.listEvents(u, REMINDER_EVENT_KINDS, REMINDER_EVENT_LIMIT);
    out[`${u}:answers`] = await repo.listEvents(u, ["feedback_answer"], 50);
    out[`${u}:builds`] = await repo.listEvents(u, ["move_built"], 1_000);
    out[`${u}:reminder1`] = await repo.listEvents(u, REMINDER_EVENT_KINDS, 1);
    out[`${u}:notFetchedKind`] = await repo.listEvents(u, ["topped_up"], 10);
    out[`${u}:movesDone`] = await repo.listMoveProposals(u, "done");
    out[`${u}:moveOpen`] = await repo.openMoveProposal(u);
    out[`${u}:swap1`] = await repo.listSwaps(u, 1);
    out[`${u}:swap5`] = await repo.listSwaps(u, 5);
  }
  out.legs = await repo.plantingLegsFor(ids);
  out.legsReversed = await repo.plantingLegsFor([...ids].reverse());
  return out;
}

describe("withMeRows", () => {
  let repo: MemoryRepo;
  let ids: string[];
  beforeEach(async () => {
    repo = await seeded();
    ids = (await repo.listConfirmedPlantings(U)).map((p) => p.id);
  });

  it("answers every read exactly as the per-table reads do (both users, every limit, legs in the asked order)", async () => {
    const expected = await readAll(repo, ids);
    const wrapped = await withMeRows(repo, U);
    expect(await readAll(wrapped, ids)).toEqual(expected);
  });

  it("answers the user's reads from ONE meRows call, and nothing else for them", async () => {
    const calls: string[] = [];
    const counting = new Proxy(repo, { get(t, k, r) { const v = Reflect.get(t, k, r); return typeof v === "function" ? (...a: unknown[]) => { calls.push(String(k)); return v.apply(t, a); } : v; } });
    const wrapped = await withMeRows(counting, U);
    await wrapped.getUser(U); await wrapped.listWalletsOf(U); await wrapped.listConfirmedPlantings(U); await wrapped.plantingLegsFor(ids);
    await wrapped.listWithdrawals(U, 10_000); await wrapped.pendingWithdrawal(U); await wrapped.listEvents(U, ["withdraw_skipped"], 10_000);
    await wrapped.listMoveProposals(U, "done"); await wrapped.openMoveProposal(U); await wrapped.listSwaps(U, 1); await wrapped.hasPlanted(U);
    expect(calls).toEqual(["meRows"]);
  });

  it("falls back to the tables when the call is unavailable", async () => {
    repo.meRowsOff = true;
    const wrapped = await withMeRows(repo, U);
    expect(wrapped).toBe(repo);
  });

  it("a write through it sends every later read to the tables (never rows older than the write)", async () => {
    const wrapped = await withMeRows(repo, U);
    expect(await wrapped.pendingWithdrawal(U)).not.toBeNull();
    const open = (await repo.listWithdrawals(U, 10))[0];
    await wrapped.setWithdrawalSkipped(open.id);
    expect(await wrapped.pendingWithdrawal(U)).toEqual(await repo.pendingWithdrawal(U));
    expect((await wrapped.listWithdrawals(U, 10))[0].skippedAt).not.toBeNull();
  });

  it("a list that hit the cap reads the table", async () => {
    const real = repo.meRows.bind(repo);
    repo.meRows = async (u, k) => real(u, k, 1);   // cap of 1: three withdrawals and many events are incomplete
    const wrapped = await withMeRows(repo, U);
    expect(await wrapped.listWithdrawals(U, 10_000)).toEqual(await repo.listWithdrawals(U, 10_000));
    expect(await wrapped.listEvents(U, ["withdraw_skipped"], 10_000)).toEqual(await repo.listEvents(U, ["withdraw_skipped"], 10_000));
  });

  it("fetches every event kind the route's reads ask for, and the cap is the longest list asked", () => {
    for (const k of ["withdraw_skipped", ...PAUSE_EVENT_KINDS, "revoke_seen", ...REMINDER_EVENT_KINDS, "feedback_answer", "move_built"]) expect(ME_EVENT_KINDS).toContain(k);
    expect(ME_MAX).toBe(10_000);
  });
});

describe("withMeRows review fixes (Kimi 12-03)", () => {
  it("M2: a user with no rules row: getRules creates the defaults, and later reads go to the tables", async () => {
    const repo = new MemoryRepo();
    await repo.upsertUser({ seedVaultPubkey: U, sgtMint: "M", skrName: null });
    const wrapped = await withMeRows(repo, U);
    const created = await wrapped.getRules(U);
    expect(await wrapped.findRules(U)).toEqual(created);
  });

  // L2: every repo method is either a known read or matches WRITES, so a new write cannot silently leave the bundle in use.
  it("L2: every repo method is a known read or a write by name", () => {
    const READS = new Set(["getUser", "listUsers", "keepalive", "getCronRun", "listStakeReplays", "getReconcileRun", "getSharedCache", "listSwapCheckRuns", "getRules", "findRules", "listManagedRules", "getWallet", "meRows", "getWalletsAmong", "listActiveWallets", "listPausedWallets", "listWalletsOf", "unplantedSwaps", "partsBySwap", "listSwaps", "skrCreditRaw", "listSentPlantings", "hasPlanted", "listPlantings", "listConfirmedPlantings", "plantingLegs", "plantingLegsFor", "plantingCarry", "listUnbookedConfirmed", "listStakeAdjustments", "watcherSpendMicrocents", "watcherCallsBy", "listWatcherCalls", "listEvents", "listEventsByKind", "topUpKinds", "getCoinDay", "getCoinDaysFor", "listCoinDays", "getSplitDay", "latestSplitDay", "listVenueDays", "listVenueHistory", "listFoundVenues", "openMoveProposal", "getMoveProposal", "listMoveProposals", "carryCreditRaw", "listUnrecordedRemainders", "peekLinkCode", "hasLinkInProgress", "withdrawalBySignature", "open", "pendingWithdrawal", "listWithdrawals", "dueWithdrawals", "openRow", "getSession"]);
    const names = Object.getOwnPropertyNames(MemoryRepo.prototype).filter((n) => n !== "constructor" && typeof (MemoryRepo.prototype as never)[n] === "function");
    expect(names.filter((n) => !READS.has(n) && !WRITES.test(n))).toEqual([]);
  });
});
