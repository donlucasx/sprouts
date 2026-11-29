import { createNoopSigner, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import { findAssociatedTokenPda, fetchMaybeToken, getApproveInstruction, getCreateAssociatedTokenIdempotentInstructionAsync, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  getInitSubscriptionAuthorityOverlayInstructionAsync,
  getCreateRecurringDelegationOverlayInstructionAsync,
  getTransferRecurringOverlayInstructionAsync,
  getRevokeDelegationOverlayInstruction,
  getRevokeSubscriptionAuthorityOverlayInstructionAsync,
  findSubscriptionAuthorityPda,
  findRecurringDelegationPda,
  fetchMaybeRecurringDelegation,
  fetchMaybeSubscriptionAuthority,
  UNKNOWN_INIT_ID,
  fetchDelegationsByDelegator,
  type Delegation,
} from "@solana/subscriptions";
import { USDC_MINT } from "./constants";
import { rpc } from "./rpc";

const DAY = 86_400n;
/** What the init approves: the most a u64 holds (the delegation, not this allowance, is the limit). */
export const APPROVE_ALL = 18_446_744_073_709_551_615n;
const now = () => BigInt(Math.floor(Date.now() / 1000));

export async function usdcAta(owner: Address): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner, mint: USDC_MINT, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return ata;
}

/**
 * Approve once: the trading wallet signs two instructions in one transaction. The first creates the per-mint subscription
 * authority (the program becomes the delegate on the USDC account); the second creates the recurring delegation to the puller:
 * `capRaw` per day, starting now, no expiry. The nonce seeds the delegation address, so it is generated at link time and stored.
 * The wallet signs later (Phantom or Mobile Wallet Adapter), so the signer here is a placeholder.
 *
 * Re-link: a wallet whose USDC subscription authority already exists (it linked before, or revoked only the delegation) gets
 * the create alone, carrying that authority's live `initId`; re-running the init would fail on chain.
 *
 * A wallet with no USDC account yet (the Saga, 2026-09-29): `createAta` prepends the idempotent associated-account create, paid
 * by the wallet, since the init sets the program as delegate on that account and fails when it is missing.
 *
 * `reapprove` (10-27, wallet BTDG): a wallet's own "revoke approvals" tool can clear the token delegate the init set while the
 * authority and the delegation stay; every pull then fails with token error 0x4. A re-link that keeps the authority puts the
 * delegate back with a plain token Approve of the authority, signed in the same transaction (simulated on mainnet: the pull lands).
 */
/** Whether the wallet's USDC associated token account is on chain. The init sets a delegate on it, so it must exist first. */
export async function readUsdcAtaExists(owner: Address): Promise<boolean> {
  return (await fetchMaybeToken(rpc(), await usdcAta(owner))).exists;
}

/**
 * Whether the wallet's USDC account still names its subscription authority as delegate, which every pull needs; null with no USDC
 * account (the run's no-USDC pause covers that). Throws on an RPC error, which must not read as a revoke.
 */
export async function readUsdcApproved(owner: Address): Promise<boolean | null> {
  const acc = await fetchMaybeToken(rpc(), await usdcAta(owner));
  if (!acc.exists) return null;
  const [authority] = await findSubscriptionAuthorityPda({ user: owner, tokenMint: USDC_MINT });
  return acc.data.delegate.__option === "Some" && acc.data.delegate.value === authority;
}

/** The wallet's USDC in base units: 0n with no USDC account; throws on an RPC error (which must not read as zero). */
export async function readUsdcBalanceRaw(owner: Address): Promise<bigint> {
  const acc = await fetchMaybeToken(rpc(), await usdcAta(owner));
  return acc.exists ? acc.data.amount : 0n;
}

export async function buildApproveOnceIxs(a: { delegator: Address; delegatee: Address; capRaw: bigint; nonce: bigint; startTs?: bigint; existingInitId?: bigint; createAta?: boolean; reapprove?: boolean }): Promise<Instruction[]> {
  const owner = createNoopSigner(a.delegator);
  const create = await getCreateRecurringDelegationOverlayInstructionAsync({
    delegator: owner,
    delegatee: a.delegatee,
    tokenMint: USDC_MINT,
    amountPerPeriod: a.capRaw,
    periodLengthS: DAY,
    startTs: a.startTs ?? now(), // optional so buildRelink stays pure (API Task 18)
    expiryTs: 0n,
    nonce: a.nonce,
    // One-transaction signup: the authority is initialised by the instruction before this one, so its init id is not known
    // yet; the SDK's sentinel tells the program to accept an authority initialised in the current slot (0 fails with error
    // 136 STALE_SUBSCRIPTION_AUTHORITY). An existing authority needs its live init id instead (`readSubscriptionAuthority`).
    expectedSubscriptionAuthorityInitId: a.existingInitId ?? UNKNOWN_INIT_ID,
  });
  const userAta = await usdcAta(a.delegator);
  if (a.existingInitId !== undefined) {
    // 10-27 (Kimi 0.1.5 r2 follow-up; wallet 2hEw, whose USDC account an account cleaner closed): a USDC account created here is new,
    // so it names no delegate and needs the Approve as much as one whose delegate was removed. Order as the app's checkApproval and
    // the confirm route accept it: the account create, the Approve, the delegation create.
    if (!a.reapprove && !a.createAta) return [create];
    const [authority] = await findSubscriptionAuthorityPda({ user: a.delegator, tokenMint: USDC_MINT });
    const approve = getApproveInstruction({ source: userAta, delegate: authority, owner, amount: APPROVE_ALL });
    if (!a.createAta) return [approve, create];
    return [await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: owner, owner: a.delegator, mint: USDC_MINT }), approve, create];
  }
  const init = await getInitSubscriptionAuthorityOverlayInstructionAsync({ owner, tokenMint: USDC_MINT, tokenProgram: TOKEN_PROGRAM_ADDRESS, userAta });
  if (!a.createAta) return [init, create];
  const createAta = await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: owner, owner: a.delegator, mint: USDC_MINT });
  return [createAta, init, create];
}

export type SubscriptionAuthorityState = { exists: false } | { exists: true; initId: bigint };

/** Whether the wallet's USDC subscription authority is already on chain, and its init id if so (needed to re-link). */
export async function readSubscriptionAuthority(delegator: Address): Promise<SubscriptionAuthorityState> {
  const [pda] = await findSubscriptionAuthorityPda({ user: delegator, tokenMint: USDC_MINT });
  const maybe = await fetchMaybeSubscriptionAuthority(rpc(), pda);
  return maybe.exists ? { exists: true, initId: BigInt(maybe.data.initId) } : { exists: false };
}

/** The recurring delegation account for a delegator, delegatee and nonce: seeded by the delegator's subscription authority. */
export async function delegationPda(a: { delegator: Address; delegatee: Address; nonce: bigint }): Promise<Address> {
  const [subscriptionAuthority] = await findSubscriptionAuthorityPda({ user: a.delegator, tokenMint: USDC_MINT });
  const [pda] = await findRecurringDelegationPda({ subscriptionAuthority, delegator: a.delegator, delegatee: a.delegatee, nonce: a.nonce });
  return pda;
}

/** Pull USDC from the delegator's account into the delegatee's own account, inside the delegation's period allowance. */
export async function buildTransferRecurringIx(a: { delegator: Address; delegatee: TransactionSigner; delegationPda: Address; amountRaw: bigint }): Promise<Instruction> {
  return getTransferRecurringOverlayInstructionAsync({
    delegatee: a.delegatee,
    delegator: a.delegator,
    delegationPda: a.delegationPda,
    delegatorAta: await usdcAta(a.delegator),
    receiverAta: await usdcAta(a.delegatee.address),
    tokenMint: USDC_MINT,
    amount: a.amountRaw,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    transferHookAccounts: [],
  });
}

/** Revoke one delegation only (rent back to the wallet); the authority stays, so a new delegation can be created in the same transaction. */
export function buildRevokeDelegationIx(a: { delegator: Address; delegationPda: Address }): Instruction {
  return getRevokeDelegationOverlayInstruction({ authority: createNoopSigner(a.delegator), delegationAccount: a.delegationPda });
}

/**
 * Other apps' delegations that ride the same (wallet, USDC) subscription authority as Sprouts (S-JK67, 11-29; Kimi scope 11-29). The
 * authority is ONE u64::MAX delegate per wallet and mint, shared by every app on this program; closing it ends every app's allowance.
 * Counted: any delegation that is not Sprouts' and names this authority or the USDC mint, live, expired or at a zero limit alike (keeping
 * the authority for them is harmless; closing it strands them). A subscription-kind delegation has no mint in its terms, so it counts.
 */
export function othersOnUsdcAuthority(list: readonly Delegation[], ownPda: Address, usdcAuthority: Address, sproutsDelegatees: readonly Address[] = []): Delegation[] {
  return list.filter((d) => d.address !== ownPda && !sproutsDelegatees.includes(d.data.header.delegatee) && (d.kind === "subscription" || d.data.subscriptionAuthority === usdcAuthority || d.data.mint === USDC_MINT));
}

/** Sprouts' OTHER delegations on this wallet (an older leash or pre-leash one beside the current), revoked with it (11-29: 2 live wallets had one). */
export function sproutsLeftovers(list: readonly Delegation[], ownPda: Address, sproutsDelegatees: readonly Address[]): Delegation[] {
  return list.filter((d) => d.address !== ownPda && d.kind !== "subscription" && sproutsDelegatees.includes(d.data.header.delegatee));
}

export type RevokePlan = { ixs: Instruction[]; authority: "closed" | "kept_for_others" | "kept_list_failed"; others: number };

/**
 * Sprouts' revoke ends Sprouts' access only (S-JK67, 11-29): close Sprouts' delegation (rent back to the wallet) and, ONLY when no other
 * app's delegation uses the wallet's USDC authority, also remove the program's delegate and close the authority (the full cleanup as
 * before). If the wallet's delegations can't be listed, the authority stays: Sprouts can no longer pull (its delegation is closed) and a
 * left-over approval moves nothing without a delegation the wallet signed, while closing it could cut off another app. The listing is
 * read at build time; an app that links in the seconds before the wallet signs is not seen (accepted).
 */
export async function buildRevokePlan(a: { delegator: Address; delegationPda: Address; sproutsDelegatees?: readonly Address[]; list?: (wallet: Address) => Promise<readonly Delegation[]> }): Promise<RevokePlan> {
  const authority = createNoopSigner(a.delegator);
  const own = getRevokeDelegationOverlayInstruction({ authority, delegationAccount: a.delegationPda });
  const sprouts = a.sproutsDelegatees ?? [];
  let others: Delegation[];
  let leftovers: Instruction[];
  try {
    const [usdcAuthority] = await findSubscriptionAuthorityPda({ user: a.delegator, tokenMint: USDC_MINT });
    const list = await (a.list ?? ((w: Address) => fetchDelegationsByDelegator(rpc() as never, w)))(a.delegator);
    others = othersOnUsdcAuthority(list, a.delegationPda, usdcAuthority, sprouts);
    leftovers = sproutsLeftovers(list, a.delegationPda, sprouts).map((d) => getRevokeDelegationOverlayInstruction({ authority, delegationAccount: d.address }));
  } catch (e) {
    console.warn(`[revoke] authority kept: listing the wallet's delegations failed (${e instanceof Error ? e.message : String(e)})`);
    return { ixs: [own], authority: "kept_list_failed", others: 0 };
  }
  if (others.length > 0) return { ixs: [own, ...leftovers], authority: "kept_for_others", others: others.length };
  return {
    ixs: [own, ...leftovers, await getRevokeSubscriptionAuthorityOverlayInstructionAsync({ user: authority, tokenMint: USDC_MINT, tokenProgram: TOKEN_PROGRAM_ADDRESS })],
    authority: "closed",
    others: 0,
  };
}

/** The revoke's instructions (buildRevokePlan's). */
export async function buildRevokeIxs(a: { delegator: Address; delegationPda: Address }): Promise<Instruction[]> {
  return (await buildRevokePlan(a)).ixs;
}

/** delegator / delegatee / expiryTs: from the account's header and terms when it exists (the re-link confirm binds them); absent otherwise. */
export type DelegationState = { exists: boolean; amountPerPeriodRaw: bigint; pulledInPeriodRaw: bigint; periodStartTs: bigint; periodLengthS: bigint;
  delegator?: Address; delegatee?: Address; expiryTs?: bigint; mint?: Address; subscriptionAuthority?: Address };

/** Read the delegation live: what the limit is, what was pulled this period, and when the period started. */
export async function readDelegation(pda: Address): Promise<DelegationState> {
  const maybe = await fetchMaybeRecurringDelegation(rpc(), pda);
  if (!maybe.exists) return { exists: false, amountPerPeriodRaw: 0n, pulledInPeriodRaw: 0n, periodStartTs: 0n, periodLengthS: 0n };
  const d = maybe.data;
  return {
    exists: true,
    amountPerPeriodRaw: BigInt(d.amountPerPeriod),
    pulledInPeriodRaw: BigInt(d.amountPulledInPeriod),
    periodStartTs: BigInt(d.currentPeriodStartTs),
    periodLengthS: BigInt(d.periodLengthS),
    delegator: d.header.delegator,
    delegatee: d.header.delegatee,
    expiryTs: BigInt(d.expiryTs),
    mint: d.mint,
    subscriptionAuthority: d.subscriptionAuthority,
  };
}

const RETRY_MS = 2_000;

/** Waits for a delegation to appear (RPC lag right after the signature), up to `waitMs`; the link and re-link confirms poll with it. */
export async function waitForDelegation(pda: Address, waitMs: number): Promise<DelegationState> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const d = await readDelegation(pda);
    if (d.exists) return d;
    if (Date.now() >= deadline) return d;
    await new Promise((r) => setTimeout(r, Math.min(RETRY_MS, Math.max(0, deadline - Date.now()))));
  }
}
