import { langOf } from "@/lib/i18n";
import { apiError, settleCode } from "@/lib/api-error";
import { NextResponse } from "next/server";
import { forgetOwnerReads } from "@/lib/memo";
import { z } from "zod";
import { getRepo } from "@/db/repo";
import { requireSession } from "@/lib/auth-guard";
import { readPosition, sharePrice, userStakePda } from "@/lib/staking";
import { getUnstakeInstructionDataDecoder, UNSTAKE_DISCRIMINATOR } from "@/generated/staking";
import { potForUser, sharesToRaw } from "@/lib/pot";
import { verifyPostedTransaction } from "@/lib/verify-tx";
import { sendPosted, waitConfirmed, settleUnconfirmed, STILL_WAITING, userAddress } from "@/lib/user-tx";
import { json } from "@/lib/json";
import type { WithdrawalRow } from "@/db/types";
import { SKR_STAKING_PROGRAM } from "@/lib/constants";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { takeSetupPrefix, WITHDRAW_SETUP_MAX, WITHDRAW_SETUP_MINTS } from "@/lib/user-setup";
import { withAppErrorLog } from "@/lib/failure-log";

export const runtime = "nodejs";
export const maxDuration = 60; // the confirmation poll (up to 30 s) must outlive any platform default

const Body = z.object({ signedTransaction: z.string() });
const COOLDOWN_S = 172_800n;
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Sends the unstake the Seed Vault signed and records the basket. The shares come from the transaction's own data, never from the
 * body [A3]; the chain must show the unstake before a row is written; the fruit-first split uses the position as it was before
 * the unstake (the shares it took, added back) [A15].
 */
async function postHandler(request: Request) {
  const lang = langOf(request);
  const session = await requireSession(request);
  if (session instanceof NextResponse) return session;
  // 11-25 (load hotfix): this user's Home chain reads on this instance are read fresh after this write (memo.ts ownerCached).
  forgetOwnerReads(session.pubkey);
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return apiError("bad_request", { error: "Bad request." }, { status: 400 }, lang);
  const repo = await getRepo();
  const user = await repo.getUser(session.pubkey);
  if (!user) return apiError("sign_in_first", { error: "Sign in first." }, { status: 401 }, lang);
  const owner = userAddress(user.seedVaultPubkey);
  let posted;
  try {
    posted = verifyPostedTransaction({ base64: parsed.data.signedTransaction, feePayer: owner, programs: [SKR_STAKING_PROGRAM, ASSOCIATED_TOKEN_PROGRAM_ADDRESS] });
  } catch (e) {
    return apiError("bad_transaction", { error: e instanceof Error ? e.message : String(e) }, { status: 400 }, lang);
  }
  // 12-02 (rent C, owner ruling): the one leading create of the user's own SKR account (payer = owner = the user) the build may add is
  // peeled first, as the app does (sign.ts takeSetup); the unstake check below reads the rest unchanged, so any other associated-token
  // instruction (another mint, another payer or owner, a second one, one after the unstake) stays in the rest and is refused there.
  let rest: typeof posted.instructions;
  try {
    rest = await takeSetupPrefix(posted.instructions.map((ix) => ({ ...ix, program: ix.program as string, accounts: ix.accounts as string[] })), owner, WITHDRAW_SETUP_MAX, WITHDRAW_SETUP_MINTS) as typeof posted.instructions;
  } catch {
    return apiError("wrong_transaction", { error: "That is not an unstake." }, { status: 400 }, lang);
  }
  // K-I4: this very unstake already recorded (a retry after a lost answer): the same basket, nothing sent again.
  const had = await repo.withdrawalBySignature(posted.signature);
  if (had && had.userPubkey === user.seedVaultPubkey) return basket(had, null);
  if (await repo.pendingWithdrawal(user.seedVaultPubkey)) return apiError("basket_busy", { error: "One basket at a time." }, { status: 409 }, lang);
  const ix = rest[0];
  if (rest.length !== 1 || ix.program !== SKR_STAKING_PROGRAM || !same(ix.data.slice(0, 8), UNSTAKE_DISCRIMINATOR)) return apiError("wrong_transaction", { error: "That is not an unstake." }, { status: 400 }, lang);
  if (!ix.accounts.includes(await userStakePda(owner))) return apiError("wrong_transaction", { error: "That unstake is for another position." }, { status: 400 }, lang);
  const { shares } = getUnstakeInstructionDataDecoder().decode(ix.data);
  const price = await sharePrice();
  const amountRaw = sharesToRaw(shares, price);

  // A send whose answer is lost is not "nothing moved" (review I3): the route holds the signature and asks the chain either way.
  let status;
  try {
    await sendPosted(posted.wire);
    status = await waitConfirmed(posted.signature);
  } catch {
    status = await waitConfirmed(posted.signature, 3);
  }
  // Item 8: an expired blockhash that never landed did not go through (a wallet approval after the build's blockhash ran out).
  const settled = status === "pending" ? await settleUnconfirmed(posted) : status;
  if (settled !== "confirmed") return apiError(settleCode(settled), { error: settled === "failed" ? "The withdrawal failed on chain. Nothing moved." : settled === "expired" ? "It did not go through. Nothing moved. Try again." : STILL_WAITING.withdraw }, { status: 409 }, lang);
  let after = await readPosition(owner);
  for (let i = 0; i < 3 && after.unstakingRaw === 0n; i++) {
    await new Promise((r) => setTimeout(r, 1_000));
    after = await readPosition(owner);
  }
  if (after.unstakingRaw === 0n) return apiError("chain_catching_up", { error: "The chain has not shown the withdrawal yet. Check again in a minute." }, { status: 409 }, lang);

  // Fruit first, the rest principal [A15]: earned as it stood before this unstake, which took `shares` from the position.
  const earnedNow = (await potForUser(repo, user, { position: { ...after, shares: after.shares + shares }, sharePrice: price })).skrEarnedRaw;
  const principalRaw = amountRaw > earnedNow ? amountRaw - earnedNow : 0n;
  // K-I4: a racing post of the same transaction that inserted first gets its row back here (unique index 0009), not a second row.
  const row = await repo.insertWithdrawal({ userPubkey: user.seedVaultPubkey, asset: "SKR", source: "sprouts", unstakeSignature: posted.signature, sharesUnstaked: shares, amountRaw, principalRaw });
  return basket(row, after.unstakeTs);
}

/** The basket answer for a recorded row: ready two days after the chain's unstake time (or the row's, when the chain gave none). */
function basket(row: WithdrawalRow, chainUnstakeTs: bigint | null) {
  const readyAt = chainUnstakeTs !== null ? new Date(Number(chainUnstakeTs + COOLDOWN_S) * 1000) : new Date(row.unstakeTs.getTime() + Number(COOLDOWN_S) * 1000);
  return NextResponse.json(json({ basket: { id: row.id, asset: "SKR", amountRaw: row.amountRaw, unstakeTs: row.unstakeTs, readyAt, delivered: row.withdrawSignature !== null, deliveredSignature: row.withdrawSignature } }));
}
export const POST = withAppErrorLog("withdraw/confirm", postHandler);
