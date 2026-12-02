import { apiError } from "@/lib/api-error";
import { NextResponse } from "next/server";
import { address } from "@solana/kit";
import { getRepo, type Repo } from "@/db/repo";
import { errorText } from "@/lib/redact";
import { rpc } from "@/lib/rpc";
import { retryUnrecordedRemainders, runPlanting } from "@/lib/plant-run";
import { cronAuthorized, realPlantingChain } from "@/lib/cron-run";
import { runWithdrawCrank } from "@/lib/withdraw-run";
import { readPosition, crankWithdraw, sharePrice } from "@/lib/staking";
import { snapshotCoins, IMPACT_LIMIT_PCT, type CoinReads } from "@/lib/coin-data";
import { snapshotVenues, scoutYields, realVenueReads } from "@/lib/venues/rates";
import { chainTxStatus, movesEnabled, proposeMoves } from "@/lib/moves";
import { decideSplits, applyToUsers } from "@/lib/split-run";
import { callConversation } from "@/lib/anthropic";
import { getQuote, pricesUsd, withJupiterRunLane } from "@/lib/jupiter";
import { storeRedeemRate } from "@/lib/store";
import { readLendingPositions } from "@/lib/holdings";
import { COINS, type Asset } from "@/domain/coins";
import { dayOf } from "@/domain/day";
import { isAutoVenue } from "@/domain/venues";
import { USDC_MINT } from "@/lib/constants";
import { alertFounder, checkWebhookCoverage, stillRevokedCheck } from "@/lib/founder-alert";
import { heliusEnsureAddresses, heliusRemoveAddresses, heliusWebhookAddresses } from "@/lib/helius";
import { flushHeliusCredits, checkHeliusCredits } from "@/lib/helius-credits";
import { config } from "@/lib/config";

export const runtime = "nodejs";
export const maxDuration = 800; // 11-25 (Pro): 300 s killed the run under Helius 429 slowdowns (19 of ~45 planted); 12-02: the crank runs first on its own 90 s budget, later deadlines shift by its time
/** The moves step reads no position past this many ms from the run's start (the planting's own cutoff is 240 s). */
const MOVES_DEADLINE_MS = 150_000;
/** The planting run starts no wallet past this (Review M1); since 11-27 also the last moment any of the route's Jupiter waits may end. */
const PLANTING_DEADLINE_MS = 240_000;
/**
 * 12-02 (app-wide audit 1.3, Kimi scope: crank first AND its own budget): the withdrawal crank runs FIRST and starts no new withdrawal
 * past this many ms from its OWN start. Before, it ran after planting with a deadline of 250 s from the route's start, while planting
 * may start a wallet at 240 s and finish one past 270 s: on a busy day no SKR withdrawal was delivered (12-02: 7 deferred), against
 * the app's "48 hours". The planting window moves out by however long the crank took, so planting keeps its full 240 s.
 */
const WITHDRAW_BUDGET_MS = 90_000;
/**
 * Audit F1: the retry of unrecorded remainders (after planting) starts no new read past this many ms from its own start. At most 20
 * reads of one transaction each; the route's 800 s kill is far away (the reconcile has its own route since 11-30).
 */
const REMAINDERS_BUDGET_MS = 20_000;
/** 11-07 run lock: a claimed run not finished after this long died (the route's limit is 800 s), so its day can be claimed again. */
const RUN_STALE_MS = 15 * 60_000;   // 11-25 (Kimi): above maxDuration 800 s, so a live run is never taken for dead

/** The run's record is best effort: failing to write it never fails the run (its outcome is already decided). */
async function finishRun(repo: Repo, day: string, startedAt: Date, ok: boolean, record: unknown) {
  try {
    await repo.finishCronRun(day, ok, json(record), new Date(), startedAt);
  } catch (e) {
    console.error(`cron: run record failed: ${errorText(e)}`);
  }
}

/**
 * The real reads behind the snapshot (spec 5.2): account bytes, the two share prices, the epoch, Jupiter's prices and a $2 quote; lending legs from today's venue rows (contracts 4).
 * 11-27 (Kimi pace scope item 5): the Jupiter reads (prices, the six quotes) run in the run lane, so they share the planting's pace in
 * this process (same key) and never wait past `jupiterDeadlineMs` (the planting's own deadline).
 */
function realCoinReads(repo: Repo, now: Date, jupiterDeadlineMs: number): CoinReads {
  return {
    accountData: async (addr) => {
      const info = await rpc().getAccountInfo(address(addr), { encoding: "base64" }).send();
      return info.value ? new Uint8Array(Buffer.from(info.value.data[0], "base64")) : null;
    },
    skrSharePrice: sharePrice,
    storeRate: storeRedeemRate,
    currentEpoch: async () => (await rpc().getEpochInfo().send()).epoch,
    prices: (mints) => withJupiterRunLane(jupiterDeadlineMs, () => pricesUsd(mints)),
    quoteOk: async (asset: Asset) => {
      // The planting's own size and settings; Jupiter's priceImpactPct is a percentage string.
      const q = await withJupiterRunLane(jupiterDeadlineMs, () => getQuote({ inputMint: USDC_MINT, outputMint: COINS[asset].mint, amountRaw: 2_000_000n, maxAccounts: 24, onlyDirectRoutes: asset === "SKR" }));
      return Number(q.priceImpactPct) < IMPACT_LIMIT_PCT;
    },
    // snapshotVenues runs before snapshotCoins, so today's venue rows exist; a failed venues step leaves the lending legs as no data.
    lendOk: async (asset) => (await repo.listVenueDays(dayOf(now))).some((r) => r.asset === asset && isAutoVenue(r.venue) && r.ok),
  };
}

/** One of the manager's steps: its failure is logged and the day goes on (planting reads whatever the rules hold). */
async function step<T>(name: string, fn: () => Promise<T>, onFail?: (e: unknown) => Promise<void>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    console.error(`cron: ${name} failed: ${errorText(e)}`);
    if (onFail) await onFail(e);
    return null;
  }
}

const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

/** Once a day (Vercel cron, bearer = CRON_SECRET): plant, crank withdrawals, reconcile the Seed Vaults' own stakes, clean up, keep the database awake. */
export async function GET(request: Request) {
  if (!cronAuthorized(request.headers.get("authorization"))) return apiError("unauthorized", { error: "Unauthorized." }, { status: 401 });
  // Review M1: the planting run starts no new wallet past 240 s (plus the crank's time, 12-02), so the remainders and the cleanup always run.
  const startedMs = Date.now();
  let run: { repo: Repo; day: string; startedAt: Date } | null = null;
  try {
    const repo = await getRepo();
    const now = new Date();
    // 11-07 (R2-2): one run at a time. A second trigger while today's run is going stops here, before it reads or moves anything.
    const day = dayOf(now);
    if (!(await repo.claimCronRun(day, now, new Date(now.getTime() - RUN_STALE_MS)))) {
      console.log(`cron: ${day} is already running, this trigger stopped`);
      return apiError("busy", { error: "Another run is going." }, { status: 409 });
    }
    run = { repo, day, startedAt: now };
    // 12-02 (audit 1.3): the withdrawal crank first, on its own budget (see WITHDRAW_BUDGET_MS).
    // Kimi M4: the crank is tolerated like a step (the rest of the day still runs; null in the record, red on the ops light), but a
    // throw there used to fail the run and alert the founder, so it still alerts.
    const crankStarted = Date.now();
    const withdrawals = await step("withdrawals", () => runWithdrawCrank({ repo, now, deadlineMs: crankStarted + WITHDRAW_BUDGET_MS, chain: { readPosition: (u) => readPosition(address(u)), crankWithdraw: (u) => crankWithdraw(address(u)) } }), async (e) => {
      await alertFounder({ channel: "ops", title: "Withdrawal crank failed", text: errorText(e).slice(0, 300), todo: "Check the Vercel logs for /api/cron/plant; no withdrawals were finished today until it is re-run" }).catch(() => {});
    });
    // Every later deadline moves out by the crank's time, so the Yield Manager steps and planting keep their windows.
    const base = startedMs + (Date.now() - crankStarted);
    // The Yield Manager's steps before the planting run (spec 6.1): snapshot the venues, then the coins (its lending legs read today's
    // venue rows), decide each stop's split, apply to users, propose moves. Budgets: decide 90 s (DECIDE_BUDGET_MS); the moves step
    // reads no position past 150 s and planting starts no new wallet past 240 s, both counted from `base` (the start plus the crank's
    // time, 12-02); the remainder retry has 20 s of its own; the reconcile has its own route (11-30); the whole route has 800 s.
    // realVenueReads() is built inside each step, so a missing JUPITER_API_KEY or RPC fails that step loudly in the log, not the run.
    const venues = await step("venues", () => snapshotVenues({ repo, now, reads: realVenueReads() }));
    const coins = await step("snapshot", () => snapshotCoins({ repo, now, reads: realCoinReads(repo, now, base + PLANTING_DEADLINE_MS) }));
    const splits = await step("decide", () => decideSplits({ repo, now, model: process.env.ANTHROPIC_API_KEY ? callConversation : null, scout: () => scoutYields(realVenueReads()) }));
    const applied = await step("apply", () => applyToUsers({ repo, now }));
    const movesDeadlineMs = base + MOVES_DEADLINE_MS;
    // R337: moves are OFF unless MOVES_ENABLED is exactly "true" (unset = off); switched on after one real move works on a phone.
    const movesOn = movesEnabled();
    const moves = !movesOn ? null : await step("moves", async () => {
      // A move's cost is priced in SOL; with no SOL price today a zero would make every move look free, so the step is skipped (logged).
      const solUsd = (await repo.getCoinDay(dayOf(now), "SOL_LEND"))?.priceUsd;
      if (!solUsd || solUsd <= 0) throw new Error("no SOL price today, moves skipped");
      return proposeMoves({
        repo,
        now,
        // Past the deadline a read fails, which proposeMoves treats as "skip this user", so a slow RPC never eats the planting window.
        positions: async (u) => {
          if (Date.now() >= movesDeadlineMs) throw new Error("moves deadline passed");
          return readLendingPositions(address(u));
        },
        solUsd,
        // T21 minor: an in-flight card's chain reads stop at the same deadline (a throw leaves the card in flight for tomorrow).
        txStatus: async (sig, card) => {
          if (Date.now() >= movesDeadlineMs) throw new Error("moves deadline passed");
          return chainTxStatus(repo, card, sig, now);
        },
      });
    });
    const chain = realPlantingChain();
    const planting = await runPlanting({ repo, now, chain, deadlineMs: base + PLANTING_DEADLINE_MS });
    // Audit F1: leftover change a booking could not record (an SKR or WSOL/USDC surplus still NULL), retried for 14 days, written once.
    const remaindersStarted = Date.now();
    const remainders = await step("remainders", () => retryUnrecordedRemainders({ repo, now, chain, deadlineMs: remaindersStarted + REMAINDERS_BUDGET_MS }));
    // 11-30 (Kimi share-gap scope B): the SKR stake reconcile (R61) moved to its own daily route, /api/cron/reconcile at 12:00 UTC, with
    // every user and a worker pool; it no longer runs here (two reconciles racing could book one stake twice).
    // 10-26: every linked wallet still on the swap webhook (founder alert when not).
    const coverage = await step("webhook coverage", () => checkWebhookCoverage({ repo, watched: () => heliusWebhookAddresses(config().heliusWebhookId), repair: (missing) => heliusEnsureAddresses(config().heliusWebhookId, missing, { tries: 2, settleMs: 500 }), prune: (extras) => heliusRemoveAddresses(config().heliusWebhookId, extras, { tries: 2, settleMs: 500, stillRevoked: stillRevokedCheck(repo) }) }));   // short: the reconcile may run to ~715 s of the 800
    // 11-19: this run's own Helius count is written, then this cycle's total is checked (ops post once at 70% and once at 90% of 1M).
    // The 13:00 swap check flushes its own count, so it is in the sum.
    const credits = await step("helius credits", async () => { await flushHeliusCredits(repo, now); return checkHeliusCredits({ repo, now }); });
    await repo.cleanupExpired();
    // The first production run (2026-09-28) planted and then answered 500 here: reading rules for a made-up user violates the
    // rules -> users foreign key. The keepalive is now a read that needs no row.
    await repo.keepalive();
    const summary = { coins: coins ? coins.filter((c) => c.ok).length : null, splits: splits ? splits.map((s) => ({ stop: s.stop, fallback: s.fallback })) : null, applied: applied ? applied.changed.length : null, venues: venues ? venues.filter((v) => v.ok).length : null, moves: moves ? moves.proposed.length : null };
    // Review M8: expired and settled cards are logged too, so a move stuck in flight shows in the log.
    const movesLine = moves ? `${moves.proposed.length} (expired ${moves.expired.length}, settled ${moves.settled.length ? moves.settled.join(" ") : 0})` : movesOn ? "failed" : "off";
    if (credits) console.log(`cron: helius credits ${credits.credits} this cycle (since ${credits.cycle})${credits.alerted ? `, alerted ${credits.alerted}%` : ""}`);
    console.log(`cron: venues ${summary.venues ?? "failed"}, coins ${summary.coins ?? "failed"}, splits ${summary.splits ? summary.splits.map((s) => `${s.stop}${s.fallback ? `(${s.fallback})` : ""}`).join(" ") : "failed"}, applied ${summary.applied ?? "failed"}, moves ${movesLine}, planted ${planting.planted.length}, skipped ${planting.skipped.length}, ${withdrawals ? `cranked ${withdrawals.cranked.length}, failed ${withdrawals.failed.length}, closed ${withdrawals.skipped.length}, deferred ${withdrawals.deferred.length}, waiting ${withdrawals.waiting?.length ?? 0}` : "withdrawals failed"}, off webhook ${coverage ? `${coverage.missing.length} (re-added ${coverage.repaired.length}), revoked extras ${coverage.extras.length} (removed ${coverage.removed.length})` : "failed"}, remainders ${remainders ? `${remainders.recorded} recorded of ${remainders.retried} retried (still missing ${remainders.still_missing}, deferred ${remainders.deferred})` : "failed"}`);
    // Kimi H2: coverage is recorded (null when its step failed) so the Daily-job light's coverage rules can fire.
    const record = { ...summary, planting, withdrawals, remainders, coverage, seconds: Math.round((Date.now() - startedMs) / 1000) };
    await finishRun(repo, day, now, true, record);
    return NextResponse.json(json(record));
  } catch (e) {
    const message = errorText(e);   // K-M10: never the RPC URL's key, in the log or the body
    console.error(`cron failed: ${message}`);
    if (run) await finishRun(run.repo, run.day, run.startedAt, false, { error: message.slice(0, 500), seconds: Math.round((Date.now() - startedMs) / 1000) });
    await alertFounder({ channel: "ops", title: "Daily job failed", text: message.slice(0, 300), todo: "Check the Vercel logs for /api/cron/plant; nothing was planted today until it is re-run" });
    return apiError("internal", { error: `Cron failed: ${message}` }, { status: 500 });
  }
}
