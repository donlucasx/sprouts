import { address, getBase58Encoder, signature as toSignature } from "@solana/kit";
import { getUnstakeInstructionDataDecoder, UNSTAKE_DISCRIMINATOR } from "@/generated/staking/instructions/unstake";
import { WITHDRAW_DISCRIMINATOR } from "@/generated/staking/instructions/withdraw";
import { CANCEL_UNSTAKE_DISCRIMINATOR } from "@/generated/staking/instructions/cancelUnstake";
import { SKR_MINT, SKR_STAKING_PROGRAM } from "./constants";
import { rpc } from "./rpc";
import { userStakePda } from "./staking";

/**
 * 11-30 (Kimi share-gap scope C): the on-chain proof of an unstake the user made from their own wallet and already withdrew. The
 * reconcile books a wallet unstake only while its 48 h cooldown shows on the position; one it never saw (11-24 run out of time, 11-25 run
 * killed) left "fewer shares, nothing unstaking", deferred for good (19 users, 11-30). The proof is the user-stake account's own history:
 * an Unstake the user signed (its exact share count is in the instruction data), not cancelled, followed by the user's Withdraw.
 */
export type WalletUnstakeProof = {
  unstakeSignature: string;
  /** Exactly what the Unstake instruction asked for (u128 shares). */
  shares: bigint;
  /** Block time, seconds. */
  ts: number;
  withdrawSignature: string | null;
  /** The user's SKR received in the Withdraw (token balance change), null without a Withdraw. */
  withdrawnRaw: bigint | null;
};

/** One successful transaction on the user-stake account, as read: who signed, the staking program's instructions, the user's SKR change. */
export type StakeTx = { signature: string; ts: number; signers: string[]; ixs: { discriminator: Uint8Array; data: Uint8Array }[]; userSkrDeltaRaw: bigint };

const same = (a: Uint8Array, b: Uint8Array) => a.length >= b.length && b.every((x, i) => a[i] === x);

/**
 * The pure part: from the account's transactions (any order), the user's Unstakes in time order, each paired with the first Withdraw
 * after it (and before the next Unstake). An Unstake followed by a CancelUnstake before any Withdraw is dropped (its shares came back).
 * Only transactions the user signed count; Sprouts' own picks are found by signature in the ledger instead.
 */
export function walletUnstakesFrom(user: string, txs: StakeTx[]): WalletUnstakeProof[] {
  const out: WalletUnstakeProof[] = [];
  let open: WalletUnstakeProof | null = null;
  for (const tx of [...txs].sort((p, q) => p.ts - q.ts || p.signature.localeCompare(q.signature))) {
    if (!tx.signers.includes(user)) continue;
    for (const ix of tx.ixs) {
      if (same(ix.discriminator, UNSTAKE_DISCRIMINATOR)) {
        if (open) out.push(open);   // a second Unstake with no Withdraw between: keep the first as unwithdrawn
        open = { unstakeSignature: tx.signature, shares: getUnstakeInstructionDataDecoder().decode(ix.data).shares, ts: tx.ts, withdrawSignature: null, withdrawnRaw: null };
      } else if (same(ix.discriminator, CANCEL_UNSTAKE_DISCRIMINATOR)) {
        open = null;
      } else if (same(ix.discriminator, WITHDRAW_DISCRIMINATOR) && open) {
        out.push({ ...open, withdrawSignature: tx.signature, withdrawnRaw: tx.userSkrDeltaRaw > 0n ? tx.userSkrDeltaRaw : 0n });
        open = null;
      }
    }
  }
  if (open) out.push(open);
  return out;
}

/** A page of 1000 signatures; more than MAX_PAGES since `sinceS` is a partial read (null: the caller defers). */
const PAGE = 1000;
const MAX_PAGES = 5;
/** At most this many transactions read per user; more is a partial read (null). */
const MAX_TXS = 400;

type RawTx = {
  transaction: { message: { accountKeys: string[]; header: { numRequiredSignatures: number }; instructions: { programIdIndex: number; data: string }[] } };
  meta: { err: unknown; loadedAddresses?: { writable: string[]; readonly: string[] }; preTokenBalances?: TokenBal[]; postTokenBalances?: TokenBal[] } | null;
};
type TokenBal = { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string } };

/** The real read: the user-stake account's successful transactions after `sinceS`, decoded; null when the read is partial or fails. */
export async function readWalletUnstakes(user: string, sinceS: number): Promise<WalletUnstakeProof[] | null> {
  try {
    const pda = await userStakePda(address(user));
    const sigs: { signature: string; ts: number }[] = [];
    let before: string | undefined;
    let complete = false;
    for (let i = 0; i < MAX_PAGES && !complete; i++) {
      const page = await rpc().getSignaturesForAddress(pda, { limit: PAGE, commitment: "finalized", ...(before ? { before: toSignature(before) } : {}) }).send();
      for (const s of page) if (s.err === null && s.blockTime !== null && Number(s.blockTime) > sinceS) sigs.push({ signature: String(s.signature), ts: Number(s.blockTime) });
      const last = page.at(-1);
      if (page.length < PAGE || !last || (last.blockTime !== null && Number(last.blockTime) <= sinceS)) complete = true;
      else before = String(last.signature);
    }
    if (!complete || sigs.length > MAX_TXS) return null;
    const b58 = getBase58Encoder();
    const txs: StakeTx[] = [];
    for (const s of sigs) {
      const t = (await rpc().getTransaction(toSignature(s.signature), { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "finalized" }).send()) as unknown as RawTx | null;
      if (!t || !t.meta) return null;   // a transaction the RPC no longer returns: partial
      const keys = [...t.transaction.message.accountKeys, ...(t.meta.loadedAddresses?.writable ?? []), ...(t.meta.loadedAddresses?.readonly ?? [])].map(String);
      const signers = keys.slice(0, t.transaction.message.header.numRequiredSignatures);
      const ixs = t.transaction.message.instructions
        .filter((ix) => keys[ix.programIdIndex] === SKR_STAKING_PROGRAM)
        .map((ix) => { const data = new Uint8Array(b58.encode(ix.data)); return { discriminator: data.slice(0, 8), data }; });
      const bal = (list: TokenBal[] | undefined) => (list ?? []).filter((b) => b.mint === SKR_MINT && b.owner === user).reduce((sum, b) => sum + BigInt(b.uiTokenAmount.amount), 0n);
      txs.push({ signature: s.signature, ts: s.ts, signers, ixs, userSkrDeltaRaw: bal(t.meta.postTokenBalances) - bal(t.meta.preTokenBalances) });
    }
    return walletUnstakesFrom(user, txs);
  } catch (e) {
    console.error(`wallet unstake proof for ${user} unreadable: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
