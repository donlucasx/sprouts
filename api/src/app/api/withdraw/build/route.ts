import { esDayHourUtc, langOf } from "@/lib/i18n";
import { apiError } from "@/lib/api-error";
import { NextResponse } from "next/server";
import { z } from "zod";
import { createNoopSigner } from "@solana/kit";
import { getRepo } from "@/db/repo";
import { requireSession } from "@/lib/auth-guard";
import { readPosition, sharePrice, buildUnstakeIx } from "@/lib/staking";
import { sharedPriceUsd } from "@/lib/shared-reads";
import { potForUser } from "@/lib/pot";
import { planPick } from "@/lib/withdraw";
import { userAddress, userTransactionCompiler } from "@/lib/user-tx";
import { plannedWithdrawSetup, setupCount, WITHDRAW_SETUP_MAX } from "@/lib/user-setup";
import { rpc } from "@/lib/rpc";
import { json } from "@/lib/json";
import { SKR_MINT } from "@/lib/constants";
import { withAppErrorLog } from "@/lib/failure-log";
import { withUserRetryBudget } from "@/lib/retry-budget";

export const runtime = "nodejs";

// 12-02 (rent C, owner ruling): `setupMax` (1) asks for the user's own SKR account create; 0.1.12 sends none and gets today's bytes.
const Body = z.object({ mode: z.enum(["earned", "amount"]), amountRaw: z.string().regex(/^\d+$/).optional(), setupMax: z.number().optional() });
const COOLDOWN_MS = 172_800_000;
const when = (d: Date) => d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", timeZone: "UTC" }) + " UTC";

/** The unstake transaction for the Seed Vault to sign, with the brief: what leaves, what stays, when it arrives (spec 6). */
async function postHandler(request: Request) {
  const lang = langOf(request);
  const session = await requireSession(request);
  if (session instanceof NextResponse) return session;
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success || (parsed.data.mode === "amount" && !parsed.data.amountRaw)) return apiError("bad_request", { error: "Bad request." }, { status: 400 }, lang);
  const repo = await getRepo();
  const user = await repo.getUser(session.pubkey);
  if (!user) return apiError("sign_in_first", { error: "Sign in first." }, { status: 401 }, lang);

  const pending = await repo.pendingWithdrawal(user.seedVaultPubkey);
  if (pending) {
    const arrives = new Date(pending.unstakeTs.getTime() + COOLDOWN_MS);
    return apiError("basket_busy", { error: `One basket at a time. Your last withdrawal arrives ${when(arrives)}.` }, { status: 409 }, lang, { when: esDayHourUtc(arrives) });
  }

  const owner = userAddress(user.seedVaultPubkey);
  const [position, price, skrUsd] = await Promise.all([readPosition(owner), sharePrice(), sharedPriceUsd(SKR_MINT).catch(() => null)]);   // 11-28: display only (planPick's sentence), the shared DAS-first read
  // The program allows one cooldown per position: a cooldown the wallet started refuses a second before any signature is asked (review I2).
  if (position.unstakingRaw > 0n) {
    const readyAt = position.unstakeTs === null ? null : new Date(Number(position.unstakeTs) * 1000 + COOLDOWN_MS);
    return apiError("basket_busy", { error: `One basket at a time. Your Seeker's wallet is already ripening a withdrawal${readyAt ? `; it arrives ${when(readyAt)}` : ""}.` }, { status: 409 }, lang, readyAt ? { when: esDayHourUtc(readyAt) } : undefined);
  }
  const pot = await potForUser(repo, user, { position, sharePrice: price });
  let plan;
  try {
    plan = planPick({ mode: parsed.data.mode, amountRaw: parsed.data.amountRaw ? BigInt(parsed.data.amountRaw) : undefined, pot, sharePrice: price, skrUsd }, lang);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return apiError(message.includes("more than") ? "withdraw_too_large" : "withdraw_refused", { error: message }, { status: message.includes("more than") ? 400 : 409 }, lang);
  }
  const ix = await buildUnstakeIx({ user: createNoopSigner(owner), shares: plan.shares });
  // 12-02 (rent C, owner ruling "User creates it when unstaking"): when the app asks (setupMax 1) and the user's SKR account is
  // missing, the unstake leads with ONE create of it, paid by the user, so the crank (staking.ts) never pays that rent. As every setup
  // (user-setup.ts), it never blocks: too little SOL, a failed read, or a failed simulation with it is today's transaction, unsimulated
  // as before; the crank then waits for the account. `setupAccounts` (0 or 1) is what the screen shows and the sign check's bound.
  const setup = parsed.data.setupMax !== undefined ? await plannedWithdrawSetup(owner, setupCount(parsed.data.setupMax, WITHDRAW_SETUP_MAX)) : [];
  const compile = await userTransactionCompiler(owner);
  let transaction: string | null = null;
  let setupAccounts = 0;
  if (setup.length > 0) {
    const withSetup = compile([...setup, ix]);
    const sim = await rpc().simulateTransaction(withSetup as Parameters<ReturnType<typeof rpc>["simulateTransaction"]>[0], { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }).send()
      .catch((e: unknown) => { console.error(`withdraw/build: the SKR account create could not be simulated for ${owner} (${e instanceof Error ? e.message : String(e)}); built without it`); return null; });
    if (sim && !sim.value.err) [transaction, setupAccounts] = [withSetup, setup.length];
    else if (sim) console.error(`withdraw/build: the unstake with the SKR account create would fail for ${owner}; built without it`);
  }
  transaction ??= compile([ix]);
  return NextResponse.json(json({ transaction, shares: plan.shares, amountRaw: plan.amountRaw, prunes: plan.prunes, brief: plan.brief, ...(parsed.data.setupMax !== undefined ? { setupAccounts } : {}) }));
}
// 11-26: the user-facing 429 budget (retry-budget.ts), at least the daily run's.
export const POST = withAppErrorLog("withdraw/build", withUserRetryBudget(postHandler));
