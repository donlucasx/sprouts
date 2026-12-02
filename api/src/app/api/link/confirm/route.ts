import { langOf } from "@/lib/i18n";
import { apiError } from "@/lib/api-error";
import { NextResponse } from "next/server";
import { address, type Address, type Base64EncodedWireTransaction } from "@solana/kit";
import { z } from "zod";
import { getRepo } from "@/db/repo";
import { clientIp, rateLimited } from "@/lib/auth-guard";
import { config } from "@/lib/config";
import { APPROVE_ALL, delegationPda, readDelegation, usdcAta, waitForDelegation } from "@/lib/subscriptions";
import { leashPda } from "@/lib/leash";
import { heliusAddAddress } from "@/lib/helius";
import { verifyPostedTransaction } from "@/lib/verify-tx";
import { rpc } from "@/lib/rpc";
import { SUBSCRIPTIONS_PROGRAM, USDC_MINT } from "@/lib/constants";
import { REVOKE_DELEGATION_DISCRIMINATOR, findSubscriptionAuthorityPda } from "@solana/subscriptions";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { errorText, isBlockhashExpiredSend, sendFailureDetail, sendFailureText } from "@/lib/redact";
import { addressOrNull, linkOwner, withFailureLog } from "@/lib/failure-log";

export const runtime = "nodejs";
export const maxDuration = 60; // the delegation poll (up to 10 s) plus the send

/** The approve-once terms link/[code] builds (buildApproveOnceIxs): $5 a day, a one-day period, no expiry. */
const DAILY_CAP_RAW = 5_000_000n;
const DAY_S = 86_400n;
const Body = z.object({ code: z.string().length(6), wallet: z.string().min(32).max(44), waitMs: z.number().int().min(0).max(10_000).optional(), signedTransaction: z.string().optional() });
/** The delegation a leash link for (wallet, garden) names, or null when the garden id is not an address. */
async function leashDelegationPda(wallet: Address, garden: string, nonce: bigint): Promise<Address | null> {
  let user: Address;
  try {
    user = address(garden);
  } catch {
    return null;
  }
  return delegationPda({ delegator: wallet, delegatee: await leashPda(wallet, user), nonce });
}

/** Links the wallet once its delegation is on chain: consumes the code, records the wallet, adds it to the swap webhook. */
async function confirm(request: Request) {
  const lang = langOf(request);
  // Per caller IP (R207 #7): the confirm can hold a function for up to 10 s, so a loop from one address is slowed here.
  if (rateLimited(`link-confirm:${clientIp(request)}`, 20)) return apiError("rate_limited", { error: "Too many requests. Try again in a minute." }, { status: 429 }, lang);
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return apiError("bad_request", { error: "Bad request." }, { status: 400 }, lang);
  const code = parsed.data.code.toUpperCase();
  let wallet: Address;
  try {
    wallet = address(parsed.data.wallet);
  } catch {
    return apiError("bad_address", { error: "That does not look like a Solana address." }, { status: 400 }, lang);
  }

  const repo = await getRepo();
  const link = await repo.peekLinkCode(code);
  if (!link) return apiError("code_unknown", { error: "This code is unknown, expired or already used." }, { status: 404 }, lang);
  if (!link.walletPubkey || !link.delegationPda) return apiError("code_not_fetched", { error: "Fetch the approval for this code first." }, { status: 409 }, lang);
  if (link.walletPubkey !== wallet) return apiError("code_other_wallet", { error: "This code was already used with another wallet. Get a new code in the app, then try again." }, { status: 409 }, lang);
  const existing = await repo.getWallet(wallet);
  if (existing && existing.userPubkey !== link.userPubkey && existing.status !== "revoked") {
    return apiError("wallet_taken", { error: "This wallet is linked to another Seeker. Revoke it there first." }, { status: 409 }, lang);
  }

  let sendError: string | null = null;
  // 11-26 (Kimi scope 2 B): the send refused these bytes for an expired blockhash; they can never land, so re-posting them is useless.
  let blockhashExpired = false;
  // The phone's own wallet posts the signed approval here [A3]: it must be this wallet's own approval for this delegation, then the API sends it.
  if (parsed.data.signedTransaction) {
    let posted;
    try {
      // The approval may begin by creating the wallet's USDC account (a wallet that never held USDC).
      // A re-link may also put back the USDC approval the wallet removed (link/[code] reapprove, 10-27): one token Approve.
      posted = verifyPostedTransaction({ base64: parsed.data.signedTransaction, feePayer: wallet, programs: [SUBSCRIPTIONS_PROGRAM, ASSOCIATED_TOKEN_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS] });
    } catch (e) {
      return apiError("bad_transaction", { error: e instanceof Error ? e.message : String(e) }, { status: 400 }, lang);
    }
    // The token program is allowed for that Approve only: this wallet's USDC account, its own USDC subscription authority as delegate,
    // the full allowance the init sets. Any other token instruction (a transfer, an approve to anyone else) is refused unsent.
    const [authorityPda] = await findSubscriptionAuthorityPda({ user: wallet, tokenMint: USDC_MINT });
    const ata = await usdcAta(wallet);
    const approveOk = (ix: { data: Uint8Array; accounts: Address[] }) => ix.data.length === 9 && ix.data[0] === 4
      && new DataView(ix.data.buffer, ix.data.byteOffset, 9).getBigUint64(1, true) === APPROVE_ALL
      && ix.accounts[0] === ata && ix.accounts[1] === authorityPda && ix.accounts[2] === wallet;
    if (posted.instructions.some((ix) => ix.program === TOKEN_PROGRAM_ADDRESS && !approveOk(ix))) return apiError("wrong_transaction", { error: "This approval is not the one Sprouts asked for. Nothing was linked; get a new code in the app." }, { status: 400 }, lang);
    const boundPda = address(link.delegationPda);
    if (!posted.instructions.some((ix) => ix.accounts.includes(boundPda))) return apiError("wrong_transaction", { error: "This approval is for another delegation. Get a new code in the app, then try again." }, { status: 400 }, lang);
    // 12-02 (app-wide audit 1.8, Kimi 5; as relink/confirm, review I2): a wallet that already has a live delegation must revoke it in
    // this same transaction, so a wallet never holds two live allowances (an old pre-leash one pays the puller directly, no floor).
    if (existing && existing.delegationPda !== link.delegationPda) {
      const old = address(existing.delegationPda);
      const revokesOld = posted.instructions.some((ix) => ix.program === SUBSCRIPTIONS_PROGRAM && ix.data.length === 1 && ix.data[0] === Number(REVOKE_DELEGATION_DISCRIMINATOR) && ix.accounts[0] === wallet && ix.accounts[1] === old);
      if (!revokesOld && (await readDelegation(old)).exists) return apiError("relink_keeps_old", { error: "This re-link does not revoke your current approval. Nothing was sent; start the re-link again." }, { status: 400 }, lang);
    }
    try {
      await rpc().sendTransaction(posted.wire as Base64EncodedWireTransaction, { encoding: "base64", preflightCommitment: "confirmed" }).send();
    } catch (e) {
      // A lost answer is not a lost approval (review I3): the delegation poll below decides, and the app retries confirm with the same code.
      // 11-01 (Kimi MED, user-d.skr): the reason was only logged, and Vercel keeps logs about an hour; it now rides the 409 below, so the
      // link_failed event (failure-log.ts) and the founder's alert carry it. An "already processed" here is the app's re-post of a landed approval.
      sendError = sendFailureText(e);
      blockhashExpired = isBlockhashExpiredSend(e);
      console.error(`link confirm: send answered with an error for ${wallet}: ${sendError}`);
      // 11-23 (carousel day): the whole failure, so the next refusal says why (the line above keeps only 140 characters).
      console.error(`link confirm: send failure detail for ${wallet}: ${sendFailureDetail(e)}`);
    }
  }

  const delegation = await waitForDelegation(address(link.delegationPda), parsed.data.waitMs ?? 10_000);
  // Every answer below keeps the stem "No delegation found" the app's retry matches (app/src/lib/confirm-retry.ts LINK_NOT_ON_CHAIN_YET).
  if (!delegation.exists) {
    const error = sendError
      ? `No delegation found: the network did not accept the approval (${sendError}). Nothing was linked. Try again.`
      : parsed.data.signedTransaction
        ? "No delegation found yet: your approval was sent but is not on chain. Trying again is safe."
        : "No delegation found for this wallet yet. Sign the approval first.";
    // 11-26: an expired blockhash answers its own code (a 0.1.13 app fetches a new approval and signs once more); the English is the
    // same sentence, so a 0.1.12 app shows the same sentence; it reads the unknown code and fails fast instead of re-posting dead bytes (Kimi 11-26).
    return apiError(sendError && blockhashExpired ? "blockhash_expired" : "no_delegation", { error }, { status: 409 }, lang);
  }
  // K-M4 (like relink/confirm): the chain must show the terms the link page built: this wallet as delegator, a delegatee that derives
  // the bound PDA, $5 a day, a one-day period, no expiry, on USDC, under this wallet's USDC subscription authority. Anything else
  // records nothing and leaves the code unburned (fails closed).
  const [authority] = await findSubscriptionAuthorityPda({ user: wallet, tokenMint: USDC_MINT });
  const termsOk = delegation.delegator === wallet && !!delegation.delegatee
    && (await delegationPda({ delegator: wallet, delegatee: delegation.delegatee, nonce: link.nonce })) === link.delegationPda
    && delegation.amountPerPeriodRaw === DAILY_CAP_RAW && delegation.periodLengthS === DAY_S && delegation.expiryTs === 0n
    && delegation.mint === USDC_MINT && delegation.subscriptionAuthority === authority;
  if (!termsOk) {
    console.error(`link confirm: the delegation at ${link.delegationPda} is not the approve-once Sprouts built for ${wallet}`);
    return apiError("wrong_transaction", { error: "This approval is not the one Sprouts asked for. Nothing was linked; get a new code in the app." }, { status: 409 }, lang);
  }

  const taken = await repo.takeLinkCode(code, wallet);
  if (!taken) return apiError("code_unknown", { error: "This code is unknown, expired or already used." }, { status: 404 }, lang);

  // The webhook add comes first so the wallet row can carry its outcome; a Helius failure never fails the link (repair pass later).
  let webhookAdded = true;
  try {
    // 11-10: every known linked wallet rides along, so one a racing link's write dropped is put back now, not at the daily pass.
    const known = await Promise.all([repo.listActiveWallets(), repo.listPausedWallets()]).then(([a, p]) => [...a, ...p].map((w) => w.pubkey), (e) => { console.error(`link confirm: known-wallet read failed, adding only the new wallet: ${errorText(e)}`); return [] as string[]; });
    await heliusAddAddress(config().heliusWebhookId, wallet, known);
  } catch (e) {
    webhookAdded = false;
    console.error(`helius add address failed for ${wallet}: ${errorText(e)}`);   // residual O3: the webhook URL carries HELIUS_API_KEY
  }
  // R297 / contracts 3.4, review I3: 'leash' only when the bound delegation is exactly the one named for leashPda(wallet, garden);
  // anything else (the puller, a rotated puller, a garden id that is not an address) is 'puller', which after go-live plants nothing
  // and asks for a re-link: the classification fails toward the safe side.
  const linkModel = (await leashDelegationPda(wallet, link.userPubkey, link.nonce)) === link.delegationPda ? "leash" : "puller";
  await repo.addWallet({ pubkey: wallet, userPubkey: link.userPubkey, delegationPda: link.delegationPda, dailyCapCents: Number(delegation.amountPerPeriodRaw / 10_000n), webhookAdded, linkModel });
  await repo.addEvent({ userPubkey: link.userPubkey, walletPubkey: wallet, kind: "wallet_linked", detail: { webhookAdded, linkModel } });
  const user = await repo.getUser(link.userPubkey);
  return NextResponse.json({ linked: true, skrName: user?.skrName ?? null });
}

/** 10-31: a failed confirm, tied to the code's owner while the code is live. */
async function confirmWho(req: Request) {
  const b = (await req.json().catch(() => null)) as { code?: unknown; wallet?: unknown } | null;
  return { userPubkey: await linkOwner(b?.code), walletPubkey: addressOrNull(b?.wallet) };
}
export const POST = withFailureLog("link_failed", "confirm", confirmWho, confirm);
