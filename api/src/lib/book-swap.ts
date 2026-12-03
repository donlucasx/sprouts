import type { Repo } from "@/db/repo";
import { rulesRowToRules } from "@/db/types";
import { usdSizeCents, WSOL, type SwapLegs, type PriceLookup } from "@/domain/sizing";
import { classifySwap } from "@/domain/classify";
import { computeRoundupCents } from "@/domain/roundup";

/** The parts of a Helius enhanced transaction the booking reads. */
export type HeliusEnhancedTx = {
  signature: string;
  timestamp: number;
  type: string;
  feePayer: string;
  tokenTransfers: { fromUserAccount: string; toUserAccount: string; mint: string; tokenAmount: number }[];
  nativeTransfers?: { fromUserAccount: string; toUserAccount: string; amount: number }[]; // lamports
  /** Lamports the fee payer paid (11-01: added back to the payer's balance change below). */
  fee?: number;
  /** Each account's net SOL change in lamports, the fee included for the payer (11-01: Titan's token-to-SOL sells). */
  accountData?: { account: string; nativeBalanceChange: number }[];
  events?: {
    swap?: {
      nativeInput?: { account: string; amount: string } | null;
      nativeOutput?: { account: string; amount: string } | null;
      tokenInputs?: SwapTokenLeg[];
      tokenOutputs?: SwapTokenLeg[];
    };
  };
};

/** A token leg of the swap event: Helius nests the amount as raw units plus decimals (there is no flat tokenAmount). */
type SwapTokenLeg = { userAccount: string; mint: string; rawTokenAmount: { tokenAmount: string; decimals: number } };

const LAMPORTS = 1e9;

const legAmount = (t: SwapTokenLeg) => Number(t.rawTokenAmount.tokenAmount) / 10 ** t.rawTokenAmount.decimals;

/**
 * The wallet's own in and out legs. The swap event is preferred (it names the wallet's legs, native SOL included);
 * the token-transfer scan is the fallback (first transfer out of the wallet, last transfer into it, so multi-hop routes read right).
 */
export function extractSwapLegs(tx: HeliusEnhancedTx, wallet: string): SwapLegs | null {
  const ev = tx.events?.swap;
  if (ev) {
    // A leg is the SUM of the wallet's entries in that coin: a wallet app that takes its fee in the swap lists it as its own
    // entry (10-06, 2xYqKn37…: 0.01215 + 1.48785 USDC), and reading only the first booked a $1.50 swap as 1 cent.
    const sumLeg = (legs: SwapTokenLeg[] | undefined) => {
      const mine = (legs ?? []).filter((t) => t.userAccount === wallet);
      if (mine.length === 0) return undefined;
      const mint = mine[0].mint;
      return { mint, tokenAmount: mine.filter((t) => t.mint === mint).reduce((s, t) => s + legAmount(t), 0) };
    };
    const tokenIn = sumLeg(ev.tokenInputs);
    const tokenOut = sumLeg(ev.tokenOutputs);
    const nativeIn = ev.nativeInput && ev.nativeInput.account === wallet ? { mint: WSOL, tokenAmount: Number(ev.nativeInput.amount) / LAMPORTS } : undefined;
    const nativeOut = ev.nativeOutput && ev.nativeOutput.account === wallet ? { mint: WSOL, tokenAmount: Number(ev.nativeOutput.amount) / LAMPORTS } : undefined;
    const inn = tokenIn ?? nativeIn;
    const out = tokenOut ?? nativeOut;
    if (inn && out) return { wallet, inMint: inn.mint, inAmount: Number(inn.tokenAmount), outMint: out.mint, outAmount: Number(out.tokenAmount) };
  }
  // No swap event (09-30: Phantom's swaps through Jupiter's Order Engine parse as INITIALIZE_ACCOUNT, transfers listed plainly):
  // the wallet's own transfers, native SOL included. A token leg wins over a native one, so rent paid alongside a token swap is
  // not mistaken for the swap; the largest native transfer is the leg otherwise. One side only, or the same mint both ways
  // (a SOL wrap), is not a swap.
  const natives = tx.nativeTransfers ?? [];
  const largest = (xs: { amount: number }[]) => xs.reduce<{ amount: number } | null>((best, t) => (best && best.amount >= t.amount ? best : t), null);
  // 11-12 (7FsS.., 3KGhya4G): a route can send the wallet's wSOL out and straight back (a wrap for the hop), listed BEFORE the
  // real USDC leg; reading the first transfer out booked 0.012 SOL as the swap's in-leg. A coin whose transfers in and out of the
  // wallet cancel is no leg: the coin is the first transfer out (last in) among coins the wallet lost (gained) on balance.
  const net = new Map<string, number>();
  for (const t of tx.tokenTransfers) {
    if (t.fromUserAccount === wallet) net.set(t.mint, (net.get(t.mint) ?? 0) - t.tokenAmount);
    if (t.toUserAccount === wallet) net.set(t.mint, (net.get(t.mint) ?? 0) + t.tokenAmount);
  }
  // Kimi 11-12: a wSOL hop that comes back a few lamports short is still a round trip; under 0.000001 SOL is dust, not a leg.
  const moved = (mint: string, sign: 1 | -1) => sign * (net.get(mint) ?? 0) > (mint === WSOL ? 1e-6 : 1e-9);
  const tokenOut = tx.tokenTransfers.find((t) => t.fromUserAccount === wallet && moved(t.mint, -1));
  const tokenIn = [...tx.tokenTransfers].reverse().find((t) => t.toUserAccount === wallet && moved(t.mint, 1));
  const nativeOut = largest(natives.filter((t) => t.fromUserAccount === wallet));
  const nativeIn = largest(natives.filter((t) => t.toUserAccount === wallet));
  // The coin is the first transfer out (last in); the amount is every transfer of that coin out of (into) the wallet, added up,
  // so a fee the wallet app takes in the same coin counts as spent (10-06, 2xYqKn37…).
  const sumOf = (dir: "fromUserAccount" | "toUserAccount", mint: string) =>
    tx.tokenTransfers.filter((t) => t[dir] === wallet && t.mint === mint).reduce((s, t) => s + t.tokenAmount, 0);
  // The amount is what the wallet lost (gained) on balance in that coin; with no transfer back it is the sum of its transfers out.
  const out = tokenOut ? { mint: tokenOut.mint, amount: Math.min(sumOf("fromUserAccount", tokenOut.mint), -(net.get(tokenOut.mint) ?? 0)) } : nativeOut ? { mint: WSOL, amount: nativeOut.amount / LAMPORTS } : null;
  const inn = tokenIn ? { mint: tokenIn.mint, amount: Math.min(sumOf("toUserAccount", tokenIn.mint), net.get(tokenIn.mint) ?? 0) } : nativeIn ? { mint: WSOL, amount: nativeIn.amount / LAMPORTS } : solGained(tx, wallet);
  if (!out || !inn || out.mint === inn.mint) return null;
  return { wallet, inMint: out.mint, inAmount: out.amount, outMint: inn.mint, outAmount: inn.amount };
}

/**
 * 11-01 (sweep: allimanncedric's two Titan sells on 10-30 were never booked): a router that sells a token for SOL can unwrap the
 * SOL in its own account and pay the wallet with no transfer Helius lists, so the wallet shows a token out and nothing in. The
 * SOL received is then only in the wallet's balance change (the fee added back when it paid it). Read ONLY when Helius itself
 * labels the transaction a SWAP: a plain token send that closes an account also gains SOL (the rent refund), and is no sale.
 * The on-chain re-check (verify-swap.ts) compares this leg with the same lamport delta, so it cannot be inflated past the chain.
 * Known bounds (Kimi 11-01, LOW): a SWAP that also closes accounts in the wallet's favour adds their rent (~0.002 SOL each) to this
 * leg, a round-up at most cents too high from the user's own USDC. The mirror (a BUY whose SOL spend shows only as a balance change)
 * is not handled: a wallet's SOL can only leave by a listed system transfer, and no such swap has been seen.
 */
function solGained(tx: HeliusEnhancedTx, wallet: string): { mint: string; amount: number } | null {
  if (tx.type !== "SWAP") return null;
  const change = tx.accountData?.find((a) => a.account === wallet)?.nativeBalanceChange;
  if (change === undefined) return null;
  const lamports = change + (tx.feePayer === wallet ? (tx.fee ?? 0) : 0);
  return lamports > 0 ? { mint: WSOL, amount: lamports / LAMPORTS } : null;
}

/** `refused` (with the wallet it was for) only when the chain check said no; every routine skip is a bare `{ booked: false }`. */
export type BookResult =
  | { booked: true; walletPubkey: string; roundupCents: number }
  /** `unpriced`: both legs are real but no price could be read; nothing is booked (never a zero round-up booked as success). */
  | { booked: false; unpriced: true; walletPubkey: string }
  | { booked: false; unpriced?: undefined; refused?: string; walletPubkey?: string };

/**
 * The on-chain re-check (lib/verify-swap, R207 #8): null when the chain agrees, corrected legs when the wallet received slightly
 * less (a token's transfer fee; the swap is booked at what arrived), else the reason the swap is refused.
 */
export type SwapVerifier = (a: { signature: string; wallet: string; legs: SwapLegs; timestamp: number }) => Promise<string | SwapLegs | null>;

/**
 * Book one swap for the first known, non-revoked wallet among its parties: size it, class it, compute the round-up, insert once.
 * A transaction the puller paid for is one of Sprouts' own plantings, never a swap to round up (review M14).
 * With `verify` (the webhook always passes it, R207 #8), the swap is re-read from chain before it is booked; the check runs only
 * once a known wallet with two legs is found, so an event Sprouts would ignore anyway costs no RPC call.
 */
export async function bookSwap(a: { repo: Repo; tx: HeliusEnhancedTx; priceUsd: PriceLookup; ignoreFeePayer?: string; verify?: SwapVerifier; stockMints?: (mints: string[]) => Promise<ReadonlySet<string>> }): Promise<BookResult> {
  // Not gated on Helius's type: a swap through a router Helius does not know arrives as INITIALIZE_ACCOUNT or UNKNOWN (09-30);
  // the legs decide, and one-sided transfers never have two.
  if (a.ignoreFeePayer && a.tx.feePayer === a.ignoreFeePayer) return { booked: false };
  const parties = new Set<string>([a.tx.feePayer]);
  for (const t of a.tx.tokenTransfers) { parties.add(t.fromUserAccount); parties.add(t.toUserAccount); }
  for (const t of a.tx.nativeTransfers ?? []) { parties.add(t.fromUserAccount); parties.add(t.toUserAccount); }
  for (const t of a.tx.events?.swap?.tokenInputs ?? []) parties.add(t.userAccount);
  for (const t of a.tx.events?.swap?.tokenOutputs ?? []) parties.add(t.userAccount);
  if (a.tx.events?.swap?.nativeInput) parties.add(a.tx.events.swap.nativeInput.account);
  // 12-03 (Supabase egress, Kimi scope 1): one read for every party (was one per party, ~29k a day), then the same first-match loop
  // in the same party order. No party, no read.
  const order = [...parties].filter(Boolean);
  const known = order.length ? await a.repo.getWalletsAmong(order) : new Map<string, never>();
  for (const pubkey of order) {
    const wallet = known.get(pubkey) ?? null;
    if (!wallet || wallet.status === "revoked") continue;
    let legs = extractSwapLegs(a.tx, pubkey);
    if (!legs) continue;
    // 10-27: a Sprouts top-up (marked before it was sent) is the user adding USDC, not a swap to round up. Checked before the
    // on-chain verify (no RPC call spent on it) and skipped quietly, not as a refusal (Kimi F3). Only this wallet's own mark counts:
    // a posted top-up's signature is not verified by the API, so a mark carrying another wallet's swap must not skip that swap.
    if ((await a.repo.topUpKinds(a.tx.signature, pubkey)).length > 0) return { booked: false };
    if (a.verify) {
      const verdict = await a.verify({ signature: a.tx.signature, wallet: pubkey, legs, timestamp: a.tx.timestamp });
      if (typeof verdict === "string") return { booked: false, refused: verdict, walletPubkey: pubkey };
      if (verdict) legs = verdict;
    }
    const rules = rulesRowToRules(await a.repo.getRules(wallet.userPubkey));
    const size = await usdSizeCents(legs, a.priceUsd);
    // No price: leave it unbooked (the signature stays free; Helius does not redeliver after our 200, so the daily missed-swap check is the net that finds it).
    if (size === null) return { booked: false, unpriced: true, walletPubkey: pubkey };
    const roundupCents = computeRoundupCents(size, rules);
    const booked = await a.repo.insertSwap({
      signature: a.tx.signature, walletPubkey: pubkey, ts: new Date(a.tx.timestamp * 1000),
      inMint: legs.inMint, inAmount: legs.inAmount, outMint: legs.outMint, outAmount: legs.outAmount,
      usdSizeCents: size, class: classifySwap(legs, a.stockMints ? await a.stockMints([legs.inMint, legs.outMint]) : undefined), roundupCents,
    });
    return booked ? { booked: true, walletPubkey: pubkey, roundupCents } : { booked: false };
  }
  return { booked: false };
}
