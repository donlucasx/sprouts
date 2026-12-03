import type { Rules } from "@/domain/roundup";
import type { Asset, LiveAsset, LendAsset, Split, Stop } from "@/domain/coins";
import type { AutoVenue, Venue, VetoReason } from "@/domain/venues";
import type { SwapClass } from "@/domain/classify";

export type UserRow = {
  seedVaultPubkey: string;
  sgtMint: string;
  skrName: string | null;
  proUntil: Date | null;
  createdAt: Date;
  wateredAt: Date | null;
  /** The position's shares and the share price on the day the Seeker joined: put in, not earned (R61). */
  joinedShares: bigint;
  joinedSharePrice: bigint;
  /** Terms + Privacy acceptance (R283, 0008). */
  termsVersion: string | null;
  termsAcceptedAt: Date | null;
};

export type WalletStatus = "active" | "paused" | "revoked";

export type WalletRow = {
  pubkey: string;
  userPubkey: string;
  delegationPda: string;
  dailyCapCents: number;
  status: WalletStatus;
  webhookAdded: boolean;
  /** Cents delivered per asset (one jsonb map since 0005); a missing coin is zero. */
  ledgerCents: Partial<Record<Asset, number>>;
  createdAt: Date;
  /** The model of the wallet's live delegation (0008): the puller, or the leash. */
  linkModel: LinkModel;
};

/**
 * `prevAllocation` and `allocationDay` are set only by the daily run (the undo, spec 4.5); any save by the user clears them.
 * `pinsByUndo` (R137, 0006): the pins were written by an undo; a save that turns the manager back on drops them, a save that carries pins clears the mark.
 */
export type RulesRow = Rules & { userPubkey: string; updatedAt: Date; prevAllocation: Split | null; allocationDay: string | null; pinsByUndo: boolean };

export type SwapRow = {
  signature: string;
  walletPubkey: string;
  ts: Date;
  inMint: string;
  inAmount: number;
  outMint: string;
  outAmount: number;
  usdSizeCents: number | null;
  class: SwapClass;
  roundupCents: number;
  plantingId: string | null;
  createdAt: Date;
};

/**
 * Cap carry round 2 (owner 11-13): an unplanted swap with what it still owes, its round-up minus the swap_parts (0013) of its sent or
 * confirmed plantings. A round-up bigger than a day's cap is pulled in parts; the planting that pulls the rest claims the swap.
 */
export type PendingSwapRow = SwapRow & { owedCents: number; partInFlight: boolean };   // partInFlight: a part sits on a `sent` planting

export type PlantingStatus = "sent" | "confirmed" | "failed";

export type PlantingRow = {
  id: string;
  userPubkey: string;
  walletPubkey: string;
  ts: Date;
  signature: string | null;
  usdcPulledCents: number;
  networkFeeCents: number;
  status: PlantingStatus;
  aiLine: string | null;
  /** The position's shares right before the send, right after confirmation, and the difference: what this planting added [A16]. */
  sharesBefore: bigint | null;
  sharesAfter: bigint | null;
  sharesMinted: bigint | null;
  /**
   * SKR slippage remainder ledger (security audit R207 #2; spec 3.2 step 4): `skrCarryInRaw` is the user's earlier remainder this
   * planting's stake drew from the puller's account (reserved while `sent`, spent once `confirmed`, given back if `failed`);
   * `skrSurplusRaw` is what this planting's swap delivered above the quote's minimum, read once after confirmation, null until then.
   */
  skrCarryInRaw: bigint;
  skrSurplusRaw: bigint | null;
};

/** `feeCents` is the 0.5% taken in USDC (R105); `rateAtPlanting` is the coin's `coin_days.rate` that day, null before the first snapshot. */
export type PlantingLegRow = { plantingId: string; asset: Asset; usdcInCents: number; amountOutRaw: bigint; staked: boolean; feeAmountRaw: bigint; feeCents: number; rateAtPlanting: number | null;
  /** The venue of a lending leg (0008); null for coin legs. */
  venue: AutoVenue | null };

export type WithdrawalSource = "sprouts" | "wallet";

export type WithdrawalRow = {
  id: string;
  userPubkey: string;
  asset: Asset;
  unstakeTs: Date;
  unstakeSignature: string | null;
  withdrawSignature: string | null;
  /** What the crank delivered after the cooldown; `amountRaw` is what was fixed at unstake time [A14]. */
  amountOutRaw: bigint | null;
  rewardDeltaRaw: bigint | null;
  cancelSignature: string | null;
  sharesUnstaked: bigint | null;
  amountRaw: bigint | null;
  /** The part of the pick above what was earned at sign time: it lowers what is put in [A15]. */
  principalRaw: bigint;
  /** "wallet": an unstake the Seed Vault made itself, found by the reconciliation; it carries no signature [A2]. */
  source: WithdrawalSource;
  /** Set by the crank when the chain had nothing unstaking for this row [A11]. */
  skippedAt: Date | null;
};

/** 11-30 (0017): the SKR history replay's state per user (shadow): resume point and running share sums since the join. */
export type StakeReplayRow = { userPubkey: string; cursorSignature: string | null; cursorTs: Date | null; replayShares: bigint; ownNetShares: bigint; sproutsNetShares: bigint; status: "ok" | "needs_seed"; updatedAt: Date };

export type StakeAdjustmentRow = { id: string; userPubkey: string; ts: Date; kind: "own_stake" | "own_unstake"; sharesDelta: bigint; amountRaw: bigint; sharePrice: bigint };

/** One sign-in on one device (R84): the token itself is never stored, only its SHA-256. */
export type SessionRow = { tokenHash: string; userPubkey: string; device: string; createdAt: Date; expiresAt: Date; revokedAt: Date | null };

/** One model call, with what it cost, so the budget is read from the table. The manager's daily calls have no user (kind `split`). */
export type WatcherCallKind = "compile" | "explain" | "propose" | "split";
export type WatcherCallRow = { id: number; ts: Date; userPubkey: string | null; kind: WatcherCallKind; inputTokens: number; outputTokens: number; costMicrocents: number };

export type EventKind =
  | "language_seen"   // 0.1.13: the phone language code at sign-in when new or changed (detail: { lang })
  | "wallet_linked"
  | "first_planting_run"   // 11-12: one heartbeat per completed hourly first-planting run (detail: planted, skipped counts, reasons: count per fixed skip-reason string); the ops dashboard reads the latest
  | "over_cap_rejected"
  | "revoke_seen"
  | "pull_failed"
  | "withdraw_failed"
  | "withdraw_skipped"
  | "run_stopped"
  | "paused_no_usdc"
  | "paused_by_user"   // security audit (R207): a user pause is recorded, so the cron can tell it from a no-USDC pause
  | "resumed"
  | "proposal_made"
  | "proposal_accepted"
  | "split_changed"
  | "split_undone"
  | "leg_fallback"
  | "venue_fallback"   // R439: a lending leg retried on its other venue
  | "leg_skipped"
  | "asset_account_missing"   // 12-02 (rent C, owner ruling): a switched-on asset waits for the user's own account (detail: { assets, day, key }, once per wallet/day), or the SKR crank waits for the user's SKR account (detail: { stage: "withdraw", assets: ["SKR"], withdrawal, day, key }, once per user/day). No founder alert
  | "coin_no_data"
  | "lend_withdrawn"
  | "move_proposed"
  | "move_done"
  | "move_dismissed"
  | "move_failed"   // C-I2 #5: the redeem landed, the deposit did not; Activity says the money is back in the wallet
  | "move_built"   // T20: the amounts one build answered (the confirm checks against them; a done move carries basis and earned from them)
  | "relinked"
  | "terms_accepted"
  | "topup_sent"   // 10-27: written before a top-up is sent, so the swap booking never rounds it up (detail: signature, usdcRaw)
  | "topped_up"   // 10-27: the top-up landed; Activity's row (detail: signature, usdcRaw, sentAt)
  | "skr_plant_sent"   // 0.1.13 Plant my SKR: written before the stake is sent, so a stake that lands after the confirm's deadline still gets its row (detail: signature, amountRaw)
  | "skr_planted"   // 0.1.13 Plant my SKR: the stake landed; Activity's row "Planted {amount} SKR" (detail: signature, amountRaw, sentAt), once per signature
  | "link_started"   // 10-31: a link code was made (the app's Approve or Another wallet); a link_started with no wallet_linked = a drop-off
  | "link_failed"   // 10-31: a link route answered a failure or threw, or the app reported one it saw (detail: step, status, error, from)
  | "signin_failed"   // 10-31: the sign-in verify answered a failure or threw (detail: step, status, error)
  | "app_error"   // an unexpected server error (a throw or 5xx) on a money route (detail: step, status, error); the ops "App errors" light counts them
  | "feedback_answer"   // 0.1.9: an answer to an in-app question (detail: question, ref, answer); /api/me asks each ref once
  | "support_message"   // 11-01: Settings > Message us (detail: topic, message, email, app, context); replies go by email
  | "remainder_unrecorded"   // audit F1 (11-13): a confirmed planting's leftover change could not be recorded (detail: plantingId, kind SKR|WSOL|USDC|legs, reason; never error text); the daily run retries it for 14 days
  | "zero_roundup"   // a webhook swap with no price after one retry was left unbooked; detail: reason "unpriced", sig (first 8 chars). Helius does not redeliver after our 200; the daily missed-swap check (detection only, 48 h window) is the net
  | "helius_credits"   // 11-19: one function instance's count of Helius credits it spent (no user; detail: cycle "YYYY-MM-DD" of the 14th, credits)
  | "helius_credit_alert"   // 11-19: the ops post at a level of the monthly credits went out (detail: cycle, level 70|90); once per level per cycle
  | "swap_refused";   // ops #9 (11-14): a webhook item that would have been a swap was not booked (refused by the chain check, or the booking threw); detail: reason enum, sig (first 8 chars). Routine non-swaps are never written

export type EventRow = { id: number; userPubkey: string | null; walletPubkey: string | null; ts: Date; kind: EventKind; detail: unknown };

/** One coin's daily snapshot (spec 5.2). `rate` is the growth measure for the coin's kind; `ok` false means no read landed. */
export type CoinDayRow = {
  day: string; asset: Asset; rate: number | null; ratePrev: number | null; ratePrevDays: number | null;
  priceUsd: number | null; liquidityUsd: number | null; priceChange24h: number | null; tradeable: boolean; lastUpdateEpoch: number | null; ok: boolean;
};

/** One stop's split for one day (spec 6.7): what was applied, the raw model answer beside it, and why it fell back if it did. */
export type SplitDayRow = { day: string; stop: Stop; split: Split; modelAnswer: unknown | null; why: string | null; fallback: string | null; callId: number | null;
  /** The day's venue pick per lending leg (0008), before the per-user 60% cap. */
  venuePick: Partial<Record<LendAsset, AutoVenue | null>> | null };

export type LinkModel = "puller" | "leash";
export type CarryKind = "SKR" | "WSOL" | "USDC";
export type MoveStatus = "open" | "dismissed" | "expired" | "done" | "failed";
export type VenueDayRow = { day: string; venue: Venue; asset: LendAsset; supplyPct: number | null; rewardsPct: number | null; utilizationPct: number | null;
  withdrawableUsd: number | null; tvlUsd: number | null; exchangeRate: number | null; avg7Pct: number | null; daysMeasured: number; eligible: boolean;
  verdict: "ok" | "avoid" | null; reason: VetoReason | null; served: unknown | null; ok: boolean };
export type FoundVenueRow = { day: string; poolId: string; project: string; symbol: string; asset: "USDC" | "SOL"; apyBasePct: number | null; tvlUsd: number | null; note: string | null };
export type MoveProposalRow = { id: string; userPubkey: string; ts: Date; asset: LendAsset; fromVenue: AutoVenue; toVenue: AutoVenue; receiptRaw: bigint; valueUsd: number;
  fromAvg7Pct: number; toAvg7Pct: number; gain30dUsd: number; costUsd: number; status: MoveStatus; redeemSignature: string | null; depositSignature: string | null; closedAt: Date | null };

export type LinkCodeRow = {
  code: string;
  userPubkey: string;
  expiresAt: Date;
  nonce: bigint;
  walletPubkey: string | null;
  delegationPda: string | null;
  used: boolean;
};

/** The domain rules from a rules row (drops the row's identity columns). */
export function rulesRowToRules(r: RulesRow): Rules {
  return {
    roundupOn: r.roundupOn,
    roundupToCents: r.roundupToCents,
    pctOn: r.pctOn,
    pctBps: r.pctBps,
    pctThresholdCents: r.pctThresholdCents,
    smallOn: r.smallOn,
    perSwapOn: r.perSwapOn,
    perSwapCents: r.perSwapCents,
    plantThresholdCents: r.plantThresholdCents,
    plantMaxDays: r.plantMaxDays,
    dailyCapCents: r.dailyCapCents,
    managed: r.managed,
    stop: r.stop,
    pins: { ...r.pins },
    allocation: { ...r.allocation },
  };
}

/**
 * 12-03 (Supabase egress, Kimi scope 3): everything /api/me reads for one user, from one call (migration 0019 me_rows). Lists keep
 * the per-table reads' order; `withdrawals` and `events` hold up to max + 1 rows, so more than `max` means "incomplete, read the table".
 */
export type MeRows = {
  max: number;
  eventKinds: readonly string[];
  user: UserRow | null;
  rules: RulesRow | null;
  wallets: WalletRow[];
  plantings: PlantingRow[];
  hasPlanted: boolean;
  legs: PlantingLegRow[];
  withdrawals: WithdrawalRow[];
  adjustments: StakeAdjustmentRow[];
  events: EventRow[];
  moves: MoveProposalRow[];
  newestSwap: SwapRow | null;
};
