import type * as T from "./types";
import type { Asset, LiveAsset, LendAsset, Stop } from "@/domain/coins";
import { isLendAsset } from "@/domain/coins";
import { setHeliusFlushTarget } from "@/lib/helius-count";
import type { Venue } from "@/domain/venues";

/** A planting as the run records it; the share columns are filled in by the run and the confirmation [A16]. */
/** `ts` is the run's own clock (the reconciliation measures age against it); left out, the store stamps the row itself. */
export type NewPlanting = Omit<T.PlantingRow, "id" | "ts" | "sharesBefore" | "sharesAfter" | "sharesMinted" | "skrCarryInRaw" | "skrSurplusRaw"> & {
  sharesBefore?: bigint | null; ts?: Date; skrCarryInRaw?: bigint; carryIn?: Partial<Record<Exclude<T.CarryKind, "SKR">, bigint>>;
  /** Cap carry round 2 (0013): the part of an oversized round-up this planting pulls; the swap itself stays unclaimed. */
  swapParts?: { signature: string; cents: number }[];
};

/** AMEND 10-04 s20 (T3 review I3): 0008's planting_legs_venue_iff_lend, checked by both repos before any write of a planting. */
export function checkLegVenues(legs: readonly { asset: string; venue: string | null }[]): void {
  for (const l of legs) {
    if (isLendAsset(l.asset) !== (l.venue != null)) {
      throw new Error(`planting leg ${l.asset} with venue ${l.venue ?? "null"}: a lending leg needs a venue and a coin leg has none (planting_legs_venue_iff_lend)`);
    }
  }
}

/** The pooled remainders a planting's legs leave with the puller (R207 #2, R295): SKR on an SKR leg; WSOL or USDC by its first leg. */
export type RemainderKind = "SKR" | "WSOL" | "USDC";
export function remainderKindsOf(legs: readonly { asset: string }[]): RemainderKind[] {
  const out: RemainderKind[] = [];
  if (legs.some((l) => l.asset === "SKR")) out.push("SKR");
  const first = legs[0]?.asset;
  if (first === "SOL_LEND") out.push("WSOL");
  else if (first === "USDC_LEND") out.push("USDC");
  return out;
}

export type NewWatcherCall = Omit<T.WatcherCallRow, "id" | "ts"> & { ts?: Date };
/** `unstakeTs` (11-30): when the unstake happened, for a wallet unstake booked after the fact from its chain proof; absent = now. */
export type NewWithdrawal = { userPubkey: string; asset: Asset; source: T.WithdrawalSource; unstakeSignature: string | null; sharesUnstaked: bigint; amountRaw: bigint; principalRaw: bigint; unstakeTs?: Date };

/** Everything the routes and the cron need from the database. One in-memory implementation for tests, one on Supabase. */
export interface Repo {
  /** `created` is true the first time this key registers; the position at join is recorded right after (R61). */
  upsertUser(u: { seedVaultPubkey: string; sgtMint: string; skrName: string | null }): Promise<{ row: T.UserRow; created: boolean }>;
  getUser(pubkey: string): Promise<T.UserRow | null>;
  listUsers(): Promise<T.UserRow[]>;
  setJoinedPosition(userPubkey: string, p: { shares: bigint; sharePrice: bigint }): Promise<void>;
  setWateredAt(userPubkey: string, at: Date): Promise<void>;

  /** Creates the defaults when the user has no rules yet. */
  getRules(userPubkey: string): Promise<T.RulesRow>;
  /** The user's rules row, or null when none was ever written: a pure read (ops #9's dry run must not create the defaults row). */
  findRules(userPubkey: string): Promise<T.RulesRow | null>;
  saveRules(userPubkey: string, r: Partial<Omit<T.RulesRow, "userPubkey" | "updatedAt">>): Promise<T.RulesRow>;
  /** Every user whose Yield Manager is on, for the daily apply (spec 6.6). */
  listManagedRules(): Promise<T.RulesRow[]>;

  addWallet(w: { pubkey: string; userPubkey: string; delegationPda: string; dailyCapCents: number; webhookAdded?: boolean; linkModel?: T.LinkModel }): Promise<T.WalletRow>;
  getWallet(pubkey: string): Promise<T.WalletRow | null>;
  /** 12-03 (egress, Kimi scope 1): the known wallets among these pubkeys, keyed by pubkey; one read per CLAIM_CHUNK pubkeys. */
  getWalletsAmong(pubkeys: string[]): Promise<Map<string, T.WalletRow>>;
  /** 12-03: /api/me's per-user rows in one call (me-rows.ts); null when the call is unavailable or its answer is not version 1. */
  meRows(userPubkey: string, eventKinds: readonly string[], max: number): Promise<T.MeRows | null>;
  listActiveWallets(): Promise<T.WalletRow[]>;
  listPausedWallets(): Promise<T.WalletRow[]>;
  /** Every status, so a revoked wallet stays visible in the app [A20]. */
  listWalletsOf(userPubkey: string): Promise<T.WalletRow[]>;
  setWalletStatus(pubkey: string, status: T.WalletStatus): Promise<void>;
  bumpLedger(pubkey: string, asset: LiveAsset, cents: number): Promise<void>;

  /** False when the signature is already booked. */
  insertSwap(s: Omit<T.SwapRow, "plantingId" | "createdAt">): Promise<boolean>;
  /** Oldest first, each with what it still owes (round-up minus parts of sent or confirmed plantings); a swap its parts paid off is left out. */
  unplantedSwaps(walletPubkey: string): Promise<T.PendingSwapRow[]>;
  /**
   * Cap carry round 2/3: each swap's parts on sent or confirmed plantings, leaving out one planting (the caller's own): their cents, and
   * whether any sits on a `sent` planting (in flight: if it fails, its cents are owed again).
   */
  partsBySwap(signatures: string[], excludePlantingId?: string): Promise<Map<string, { cents: number; inFlight: boolean }>>;
  /** Across the user's wallets, newest first. */
  listSwaps(userPubkey: string, limit: number): Promise<T.SwapRow[]>;
  /** Claims the swaps for a planting in one conditional statement (only unclaimed ones); returns how many were claimed. */
  claimSwaps(signatures: string[], plantingId: string): Promise<number>;
  /** Gives a planting's swaps back to the unplanted set (a send that never landed, or a claim another run won). */
  releaseSwaps(plantingId: string): Promise<void>;

  insertPlanting(p: NewPlanting, legs: Omit<T.PlantingLegRow, "plantingId">[]): Promise<T.PlantingRow>;
  setPlantingStatus(id: string, status: T.PlantingStatus, signature?: string): Promise<void>;
  /** 11-30 (Kimi sent-reconcile scope, guard 1): moves a planting out of `sent` only if it is still `sent`; true when THIS call did it.
   *  Two reconcilers that overlap (an hourly pass and the daily run) can then never both book one planting. */
  settleSentPlanting(id: string, status: "confirmed" | "failed"): Promise<boolean>;
  setPlantingShares(plantingId: string, p: { before: bigint | null; after: bigint; minted: bigint }): Promise<void>;
  /** 12-02 (audit 1.2): as setPlantingShares, only while shares_minted is still NULL; true when this call wrote it (the repair's claim). */
  setPlantingSharesIfUnset(plantingId: string, p: { before: bigint | null; after: bigint; minted: bigint }): Promise<boolean>;
  /** 12-02 (audit 1.2): confirmed plantings at or after `since` whose booking never ran (shares_minted NULL), oldest first. */
  listUnbookedConfirmed(since: Date): Promise<T.PlantingRow[]>;
  /** R141: the leg's amount becomes what landed, once read after confirmation. */
  setLegAmountOut(plantingId: string, asset: LiveAsset, amountOutRaw: bigint): Promise<void>;
  /**
   * R207 #2: the user's SKR remainder still in the puller's account, = the surplus of their confirmed plantings minus the carry of
   * their sent and confirmed ones. Only this user's rows count; a failed planting's carry is given back.
   */
  skrCreditRaw(userPubkey: string): Promise<bigint>;
  /** R207 #2: a confirmed planting's surplus, written once (a second booking of the same planting never overwrites or adds). */
  setPlantingSkrSurplus(plantingId: string, surplusRaw: bigint): Promise<void>;
  /** Plantings still `sent` (their send threw before confirmation) that started before `olderThan`. */
  listSentPlantings(olderThan: Date): Promise<T.PlantingRow[]>;
  /** First planting (domain/threshold.ts): the user has a planting that is `sent` or `confirmed` (a failed one does not count). */
  hasPlanted(userPubkey: string): Promise<boolean>;
  /** Newest first, any status. */
  listPlantings(userPubkey: string, limit: number): Promise<T.PlantingRow[]>;
  /** Oldest first. */
  /** `limit` caps the read explicitly (the tax export; audit 10-08): without it the read is the server's own row cap. */
  listConfirmedPlantings(userPubkey: string, limit?: number): Promise<T.PlantingRow[]>;
  plantingLegs(plantingId: string): Promise<T.PlantingLegRow[]>;
  /** Every leg of the given plantings in one read (no N+1), grouped in the order of `plantingIds`. */
  plantingLegsFor(plantingIds: string[]): Promise<T.PlantingLegRow[]>;

  addStakeAdjustment(a: Omit<T.StakeAdjustmentRow, "id" | "ts">): Promise<void>;
  listStakeAdjustments(userPubkey: string): Promise<T.StakeAdjustmentRow[]>;

  addEvent(e: Omit<T.EventRow, "id" | "ts">): Promise<void>;
  /** The user's events of the given kinds, newest first, at most `limit`: Activity's split rows (spec 3.2). */
  listEvents(userPubkey: string, kinds: T.EventKind[], limit: number): Promise<T.EventRow[]>;
  /** 11-19: every user's events of one kind written at or after `since`, oldest first (by id); all of them unless `limit` is given (Helius credit sums). */
  listEventsByKind(kind: T.EventKind, since: Date, limit?: number): Promise<T.EventRow[]>;
  /**
   * 10-27: which top-up events (topup_sent, topped_up) THIS wallet wrote for this signature; the swap booking skips a marked one.
   * Scoped to the wallet: the API does not verify a posted signature (the chain does), so a mark is only trusted for its own wallet.
   */
  topUpKinds(signature: string, walletPubkey: string): Promise<T.EventKind[]>;

  putNonce(n: { nonce: string; expiresAt: Date }): Promise<void>;
  /** One atomic step; false when unknown, used or expired. */
  useNonce(nonce: string, pubkey: string): Promise<boolean>;

  putLinkCode(c: { code: string; userPubkey: string; expiresAt: Date; nonce: bigint }): Promise<void>;
  /** Unexpired and unused, or null. */
  peekLinkCode(code: string): Promise<T.LinkCodeRow | null>;
  /** The first wallet that fetches the transaction owns the code. */
  bindLinkCode(code: string, walletPubkey: string, delegationPda: string): Promise<void>;
  /** True while a link code bound to this wallet is unexpired, or used (a used code stays protective past expiry: confirm burns it, then needs seconds on the webhook before the row is written): a link is in progress or just finished (read-only; the daily webhook prune keeps such a wallet). */
  hasLinkInProgress(walletPubkey: string): Promise<boolean>;
  /** Consumes the code for the wallet it is bound to, only after the chain confirmed the delegation. */
  takeLinkCode(code: string, walletPubkey: string): Promise<T.LinkCodeRow | null>;

  /** K-I4: a signature already recorded (unique index 0009) answers the existing row, never a second one. */
  insertWithdrawal(w: NewWithdrawal): Promise<T.WithdrawalRow>;
  withdrawalBySignature(unstakeSignature: string): Promise<T.WithdrawalRow | null>;
  /** Not delivered, not cancelled, not skipped, either source: the basket (a cooldown the wallet started is one too, review I2). */
  pendingWithdrawal(userPubkey: string): Promise<T.WithdrawalRow | null>;
  /** Newest first. */
  listWithdrawals(userPubkey: string, limit: number): Promise<T.WithdrawalRow[]>;
  /** Not delivered, not cancelled, not skipped, unstaked before `before` [A11]. */
  dueWithdrawals(before: Date): Promise<T.WithdrawalRow[]>;
  /**
   * The three closes change a row only while it is still open (withdraw_signature, cancel_signature and skipped_at all null) and
   * answer whether one changed (11-14, ops #6): a closed row is never overwritten by a later close.
   */
  setWithdrawalDone(id: string, signature: string, amountOutRaw: bigint): Promise<boolean>;
  setWithdrawalCancelled(id: string, signature: string): Promise<boolean>;
  /**
   * Closes a row the chain has nothing unstaking for (a cancel the app did not see, or a wallet-side withdrawal already taken), or
   * one a newer cooldown superseded. Skipped, not cancelled: its principal always stays in the pot; its pick counts unless a later
   * whole-cooldown row holds its SKR again (lib/pot absorbedPickIds).
   */
  setWithdrawalSkipped(id: string): Promise<boolean>;

  /** Replaces any live session of the same user on the same device (R84: one per wallet per device). */
  putSession(s: { tokenHash: string; userPubkey: string; device: string; expiresAt: Date }): Promise<void>;
  getSession(tokenHash: string): Promise<T.SessionRow | null>;
  revokeSession(tokenHash: string): Promise<void>;
  revokeAllSessions(userPubkey: string): Promise<void>;
  /** Nonces, link codes and dead sessions older than a day (review M10). */
  cleanupExpired(): Promise<void>;

  /** One light read so a free-tier database sees traffic every day; needs no user row. */
  keepalive(): Promise<void>;

  /** 11-07 run lock (0010): claims `day`'s run; false while another run of that day is going (not finished, started after `staleBefore`). */
  claimCronRun(day: string, now: Date, staleBefore: Date): Promise<boolean>;
  /** The run's record (free Vercel keeps no logs): when it ended, whether it got through, what it did. */
  /** `startedAt` is the `now` this invocation claimed with: a run that outlived its claim (day re-claimed) cannot finish the newer run's row. */
  finishCronRun(day: string, ok: boolean, summary: unknown, now: Date, startedAt: Date): Promise<void>;
  /** 11-24: the day's run record (the hourly rescue reads which wallets the daily run could not reach); null when there is none. */
  getCronRun(day: string): Promise<{ startedAt: Date; finishedAt: Date | null; ok: boolean | null; summary: unknown } | null>;
  /** 11-27 (0014): the missed-swap check's own run lock and record, the same rules as claimCronRun / finishCronRun. */
  claimSwapCheckRun(day: string, now: Date, staleBefore: Date): Promise<boolean>;
  finishSwapCheckRun(day: string, ok: boolean, summary: unknown, now: Date, startedAt: Date): Promise<void>;
  /** The check's finished runs since `since` (by finish time), newest first, at most `limit` (its lookback and repeat history). */
  listSwapCheckRuns(since: Date, limit: number): Promise<{ day: string; finishedAt: Date; ok: boolean | null; summary: unknown }[]>;
  /** 11-30 (0016): the SKR stake reconcile's own run lock and record, the same rules as claimCronRun / finishCronRun / getCronRun. */
  claimReconcileRun(day: string, now: Date, staleBefore: Date): Promise<boolean>;
  finishReconcileRun(day: string, ok: boolean, summary: unknown, now: Date, startedAt: Date): Promise<void>;
  getReconcileRun(day: string): Promise<{ startedAt: Date; finishedAt: Date | null; ok: boolean | null; summary: unknown } | null>;
  /** 11-30 (0017): the SKR history replay's state (shadow), every user's row; and one row written (upsert). */
  listStakeReplays(): Promise<T.StakeReplayRow[]>;
  putStakeReplay(row: Omit<T.StakeReplayRow, "updatedAt">): Promise<void>;
  /** 11-28 (0015): the cross-instance cache (lib/shared-cache.ts). A row past its expiry may still come back; the caller judges it. */
  getSharedCache(key: string): Promise<{ value: unknown; expiresAt: Date } | null>;
  /** Writes (or replaces) one entry; `pruneBefore` set: rows that expired before it are deleted too. */
  putSharedCache(key: string, value: unknown, expiresAt: Date, pruneBefore?: Date): Promise<void>;

  // The watcher's budget (spec 6): every model call recorded; spend since a moment, calls by one user since a moment.
  addWatcherCall(c: NewWatcherCall): Promise<number>;
  /** A reserved call's real usage, once the model has answered (R207 #6: calls are reserved at an estimate before they run). */
  settleWatcherCall(id: number, u: { inputTokens: number; outputTokens: number; costMicrocents: number }): Promise<void>;
  /** A reservation given back: refused over a cap, or the model was never reached. */
  deleteWatcherCall(id: number): Promise<void>;
  watcherSpendMicrocents(since: Date): Promise<number>;
  watcherCallsBy(userPubkey: string, since: Date): Promise<number>;
  listWatcherCalls(): Promise<T.WatcherCallRow[]>;

  // The Yield Manager's tables (spec 5.2, 6.7).
  putCoinDay(row: T.CoinDayRow): Promise<void>;
  getCoinDay(day: string, asset: LiveAsset): Promise<T.CoinDayRow | null>;
  /** The rows for the given (day, asset) pairs in one read; a pair with no row is simply absent. */
  getCoinDaysFor(keys: { day: string; asset: LiveAsset }[]): Promise<T.CoinDayRow[]>;
  /** One asset's rows from `sinceDay` on, oldest first. */
  listCoinDays(asset: LiveAsset, sinceDay: string): Promise<T.CoinDayRow[]>;
  putSplitDay(row: T.SplitDayRow): Promise<void>;
  getSplitDay(day: string, stop: Stop): Promise<T.SplitDayRow | null>;
  /** The newest row for the stop, or the newest strictly before `beforeDay` when given. */
  latestSplitDay(stop: Stop, beforeDay?: string): Promise<T.SplitDayRow | null>;

  // 0008: venues and the scout (contracts 4)
  putVenueDay(row: T.VenueDayRow): Promise<void>;
  listVenueDays(day: string): Promise<T.VenueDayRow[]>;
  /** Oldest first. */
  listVenueHistory(venue: Venue, asset: LendAsset, sinceDay: string): Promise<T.VenueDayRow[]>;
  putFoundVenues(rows: T.FoundVenueRow[]): Promise<void>;
  /** Newest first. */
  listFoundVenues(sinceDay: string, limit: number): Promise<T.FoundVenueRow[]>;
  // moves
  /** Null when one is already open for the user (unique index move_proposals_one_open). */
  insertMoveProposal(p: Omit<T.MoveProposalRow, "id" | "ts" | "status" | "redeemSignature" | "depositSignature" | "closedAt">): Promise<T.MoveProposalRow | null>;
  openMoveProposal(userPubkey: string): Promise<T.MoveProposalRow | null>;
  getMoveProposal(id: string): Promise<T.MoveProposalRow | null>;
  /** One user's proposals in one status, oldest closed first (closed_at, then ts): a done move's carry reads these, not the events. */
  listMoveProposals(userPubkey: string, status: T.MoveStatus): Promise<T.MoveProposalRow[]>;
  /**
   * Compare-and-set (C-I2, K-I1..K-I3): the card moves from `from` to `to` only while its status is still `from` and, with `notInFlight`,
   * no redeem signature is stored (an in-flight move is never dismissed or expired). True when the row changed; false means someone
   * else's write won, and the caller re-reads. Never writes a signature.
   */
  transitionMoveProposal(id: string, from: T.MoveStatus, to: T.MoveStatus, opts?: { notInFlight?: boolean }): Promise<boolean>;
  /** Compare-and-set: both signatures onto an OPEN card that has none yet (stored before the redeem is sent); a stored one is never overwritten. */
  storeMoveSignatures(id: string, sig: { redeem: string; deposit: string }): Promise<boolean>;
  /** Compare-and-set: an OPEN card whose stored redeem is `redeem` (it never landed: nothing moved) goes back to no signatures. */
  clearMoveSignatures(id: string, redeem: string): Promise<boolean>;
  // carry (SKR keeps skrCreditRaw / setPlantingSkrSurplus / skrCarryInRaw unchanged)
  carryCreditRaw(userPubkey: string, kind: T.CarryKind): Promise<bigint>;
  /** The carry a planting drew (kind -> carry_in_raw), so a late booking can compute its surplus. */
  plantingCarry(plantingId: string): Promise<Partial<Record<"WSOL" | "USDC", bigint>>>;
  /** Written once per (planting, kind); creates the row when the planting carried nothing in. */
  setPlantingSurplus(plantingId: string, kind: Exclude<T.CarryKind, "SKR">, surplusRaw: bigint): Promise<void>;
  /**
   * Audit F1: confirmed plantings since `since` with a signature whose remainder (by remainderKindsOf) is still unrecorded: SKR with
   * skr_surplus_raw NULL, WSOL/USDC with no carry row of that kind holding a surplus. One entry per (planting, kind), newest first.
   */
  listUnrecordedRemainders(since: Date): Promise<{ planting: T.PlantingRow; legs: T.PlantingLegRow[]; kind: RemainderKind }[]>;
  // links and terms
  setWalletLink(pubkey: string, l: { delegationPda: string; linkModel: T.LinkModel; dailyCapCents?: number }): Promise<void>;   // the cap refreshed from the new delegation on a re-link
  setTermsAccepted(userPubkey: string, version: string, at: Date): Promise<void>;
}

let forTests: Repo | null = null;
let live: Repo | null = null;

export function setRepoForTests(repo: Repo | null) {
  forTests = repo;
}

/** The Supabase repo in production; whatever a test injected otherwise. */
export async function getRepo(): Promise<Repo> {
  if (forTests) return forTests;
  if (!live) {
    const { SupabaseRepo } = await import("./supabase");
    const { alertAllowed, alertFounder, founderCardFor } = await import("@/lib/founder-alert");
    const repo = new SupabaseRepo();
    // 10-26: every event write that someone should act on (a pause, a revoke, a failed planting, a stopped run) also reaches the
    // founder's webhook, here at the one place they are all written. After the write, and never failing it.
    const write = repo.addEvent.bind(repo);
    repo.addEvent = async (e) => {
      await write(e);
      const probe = founderCardFor(e);
      if (!probe || !alertAllowed(e)) return;
      // 11-11: the card names the user by their .skr name (one read, only for an alert that will be sent; a failed read keeps the short key).
      const skrName = e.userPubkey ? (await repo.getUser(e.userPubkey).catch(() => null))?.skrName ?? null : null;
      await alertFounder(founderCardFor(e, { skrName }) ?? probe);
    };
    live = repo;
  }
  return live;
}

// 11-19 (fix round 2): a request's Helius credit count is flushed through the repo; helius-count.ts takes it from here so that it
// imports nothing from db/ (the app's tests load rpc.ts, which imports helius-count).
setHeliusFlushTarget(getRepo);
