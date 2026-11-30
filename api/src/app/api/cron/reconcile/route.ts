import { apiError } from "@/lib/api-error";
import { NextResponse } from "next/server";
import { address } from "@solana/kit";
import { getRepo, type Repo } from "@/db/repo";
import { errorText } from "@/lib/redact";
import { cronAuthorized } from "@/lib/cron-run";
import { dayOf } from "@/domain/day";
import { alertFounder } from "@/lib/founder-alert";
import { flushHeliusCredits } from "@/lib/helius-credits";
import { readPosition, sharePrice } from "@/lib/staking";
import { signaturesFinalized } from "@/lib/finality";
import { readWalletUnstakes } from "@/lib/stake-proof";
import { previousDeferred, reconcileOwnStakes, RECONCILE_CONCURRENCY } from "@/lib/reconcile";
import { readStakeEvents } from "@/lib/stake-events";
import { shadowReplay, type ReplaySummary } from "@/lib/stake-replay";

export const runtime = "nodejs";
/**
 * 11-30 (Kimi share-gap scope B, his ruling "Build it now"): the SKR stake reconcile (R61) on its own daily route, 12:00 UTC (vercel.json),
 * two hours before the plant run. Inside the plant run it had what was left of 800 s for every user, and listUsers stopped at 1000 rows:
 * 791 of 1791 users were never reconciled (their own wallet stakes showed as earned) and a run that ran out of time missed wallet
 * unstakes for good. Here: every user, RECONCILE_CONCURRENCY at a time, the same per-user rules, plus the proof heal (lib/stake-proof).
 */
export const maxDuration = 800;
/** No user is started past this many ms from the route's start (a user's finality wait is at most 30 s, its writes a few more). */
const RECONCILE_DEADLINE_MS = 700_000;
/** 11-30 (stake-replay scope item 2): the shadow replay runs AFTER the reconcile (it compares with booked facts), starting no user past
 *  this, with a transaction budget per user and per run; what it does not reach resumes from each user's cursor the next day. */
/** Dry run 11-30 (whole history): ~29 transactions/s at 8 at a time; a user started at the cutoff reads at most 150 (~40 s), so the run
 *  ends by ~720 s, inside the route's 800 s even after the reconcile's ~135 s. The backfill of every account's history takes some days. */
const REPLAY_DEADLINE_MS = 680_000;
const REPLAY_TXS_PER_USER = 150;
const REPLAY_TXS_PER_RUN = 12_000;
/** The lock: a claimed run not finished after this long died (limit 800 s), so its day can be claimed again. */
const RUN_STALE_MS = 15 * 60_000;

const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

/** The record is best effort: failing to write it never fails the run. */
async function finishRun(repo: Repo, day: string, startedAt: Date, ok: boolean, record: unknown) {
  try {
    await repo.finishReconcileRun(day, ok, json(record), new Date(), startedAt);
  } catch (e) {
    console.error(`reconcile: run record failed: ${errorText(e)}`);
  }
}

/** Once a day (Vercel cron, bearer = CRON_SECRET). */
export async function GET(request: Request) {
  if (!cronAuthorized(request.headers.get("authorization"))) return apiError("unauthorized", { error: "Unauthorized." }, { status: 401 });
  const startedMs = Date.now();
  let run: { repo: Repo; day: string; startedAt: Date } | null = null;
  try {
    const repo = await getRepo();
    const now = new Date();
    const day = dayOf(now);
    if (!(await repo.claimReconcileRun(day, now, new Date(now.getTime() - RUN_STALE_MS)))) {
      console.log(`reconcile: ${day} is already running, this trigger stopped`);
      return apiError("busy", { error: "Another run is going." }, { status: 409 });
    }
    run = { repo, day, startedAt: now };
    // Yesterday's deferred users go first (11-25, S-HJAK): this route's own record; before its first record, the plant run's (where
    // the reconcile ran until 11-30). No usable record: the day-rotated order.
    const yesterday = dayOf(new Date(startedMs - 86_400_000));
    const lastDeferred = previousDeferred(await repo.getReconcileRun(yesterday).catch(() => null))
      ?? previousDeferred(await repo.getCronRun(yesterday).catch(() => null));
    const reconciled = await reconcileOwnStakes({
      repo, now, deadlineMs: startedMs + RECONCILE_DEADLINE_MS, previousDeferred: lastDeferred, concurrency: RECONCILE_CONCURRENCY,
      chain: { readPosition: (u) => readPosition(address(u), "finalized"), sharePrice, finalized: signaturesFinalized, walletUnstakes: readWalletUnstakes },
    });
    // SHADOW (nothing booked, nothing users see): its failure is logged and recorded as null, never fails the reconcile.
    let replay: ReplaySummary | null = null;
    try {
      replay = await shadowReplay({
        repo, deadlineMs: startedMs + REPLAY_DEADLINE_MS, concurrency: RECONCILE_CONCURRENCY, maxTxsPerUser: REPLAY_TXS_PER_USER, maxTxsPerRun: REPLAY_TXS_PER_RUN,
        readEvents: readStakeEvents, readPosition: (u) => readPosition(address(u), "finalized"),
      });
      console.log(`stake replay (shadow): checked ${replay.checked}, exact ${replay.exact}, mismatched ${replay.mismatched.length}, unreadable ${replay.unreadable}, backlog ${replay.backlog}, not started ${replay.notStarted}, txs ${replay.txs}`);
    } catch (e) {
      console.error(`stake replay (shadow) failed: ${errorText(e)}`);
    }
    await flushHeliusCredits(repo, now).catch((e) => { console.error(`reconcile: helius credits not flushed: ${errorText(e)}`); });
    console.log(`reconcile: adjusted ${reconciled.adjusted.length} (healed ${reconciled.healed?.length ?? 0}), skipped ${reconciled.skipped.length}, deferred ${reconciled.deferred.length}`);
    // The shape the plant run wrote (summary.reconciled), so previousDeferred and anything reading it work unchanged.
    const record = { reconciled, replay, seconds: Math.round((Date.now() - startedMs) / 1000) };
    await finishRun(repo, day, now, true, record);
    return NextResponse.json(json(record));
  } catch (e) {
    const message = errorText(e);
    console.error(`reconcile route failed: ${message}`);
    if (run) await finishRun(run.repo, run.day, run.startedAt, false, { reconciled: null, error: message.slice(0, 500), seconds: Math.round((Date.now() - startedMs) / 1000) });
    await alertFounder({ channel: "ops", title: "Daily SKR reconcile failed", text: message.slice(0, 300), todo: "Check the Vercel logs for /api/cron/reconcile; it runs again tomorrow" }).catch(() => {});
    return apiError("internal", { error: `Reconcile failed: ${message}` }, { status: 500 });
  }
}
