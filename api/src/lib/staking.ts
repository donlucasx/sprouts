import {
  getProgramDerivedAddress, getAddressEncoder, pipe, createTransactionMessage, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions, signTransactionMessageWithSigners,
  assertIsTransactionWithBlockhashLifetime, getSignatureFromTransaction,
  type Address, type Instruction, type TransactionSigner, type Commitment,
} from "@solana/kit";
import { sendAndConfirmByPolling } from "./confirm";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { getStakeInstructionAsync, getWithdrawInstructionAsync, getUnstakeInstructionAsync, getCancelUnstakeInstructionAsync, fetchMaybeUserStake, fetchStakeConfig } from "@/generated/staking";
import { SKR_STAKING_PROGRAM, STAKE_CONFIG, STAKE_VAULT, GUARDIAN_POOL, SKR_MINT } from "./constants";
import { rpc } from "./rpc";
import { pullerSigner } from "./puller";
import { config } from "./config";

const enc = getAddressEncoder();

/** The staked position keyed by the user (the Seed Vault key): seeds ["user_stake", stake_config, user, guardian_pool]. */
export async function userStakePda(user: Address): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: SKR_STAKING_PROGRAM,
    seeds: ["user_stake", enc.encode(STAKE_CONFIG), enc.encode(user), enc.encode(GUARDIAN_POOL)],
  });
  return pda;
}

export async function skrAta(owner: Address): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner, mint: SKR_MINT, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return ata;
}

/** stake(amount): only `payer` signs; `user` is the beneficiary and never signs. SKR leaves the payer's token account. */
export async function buildStakeIx(a: { payer: TransactionSigner; user: Address; amountRaw: bigint }): Promise<Instruction> {
  return getStakeInstructionAsync({
    stakeConfig: STAKE_CONFIG,
    guardianPool: GUARDIAN_POOL,
    payer: a.payer,
    user: a.user,
    userStake: await userStakePda(a.user),
    userTokenAccount: await skrAta(a.payer.address),
    stakeVault: STAKE_VAULT,
    mint: SKR_MINT,
    program: SKR_STAKING_PROGRAM,
    amount: a.amountRaw,
  });
}

/** The unstake, signed by the Seed Vault key (the user), which is the one act only the Seeker can do. The shares are in the data the wallet signs. */
export async function buildUnstakeIx(a: { user: TransactionSigner; shares: bigint }): Promise<Instruction> {
  return getUnstakeInstructionAsync({
    user: a.user, stakeConfig: STAKE_CONFIG, guardianPool: GUARDIAN_POOL, userStake: await userStakePda(a.user.address), stakeVault: STAKE_VAULT, mint: SKR_MINT,
    shares: a.shares, program: SKR_STAKING_PROGRAM,
  });
}

/** Put the fruit back during the cooldown: cancel_unstake restores the shares. Signed by the user. */
export async function buildCancelUnstakeIx(a: { user: TransactionSigner }): Promise<Instruction> {
  return getCancelUnstakeInstructionAsync({
    user: a.user, stakeConfig: STAKE_CONFIG, guardianPool: GUARDIAN_POOL, userStake: await userStakePda(a.user.address), stakeVault: STAKE_VAULT, program: SKR_STAKING_PROGRAM,
  });
}

/** withdraw: permissionless after the 48-hour cooldown; pays out to the user's SKR token account. */
export async function buildWithdrawIx(a: { user: Address }): Promise<Instruction> {
  return getWithdrawInstructionAsync({
    userStake: await userStakePda(a.user),
    stakeConfig: STAKE_CONFIG,
    user: a.user,
    stakeVault: STAKE_VAULT,
    userTokenAccount: await skrAta(a.user),
    program: SKR_STAKING_PROGRAM,
  });
}

/**
 * The crank's instructions: the withdraw into the user's SKR account, nothing else. Sprouts stakes for the user, so that account may
 * never have existed (10-05: the Saga's 5 SKR failed with AccountNotInitialized); the crank used to create it with the puller paying.
 * 12-02 (rent C, owner ruling "User creates it when unstaking"): it never does now. The user's own withdraw creates it (withdraw/build,
 * user-setup.ts plannedWithdrawSetup); when it is missing at delivery, crankWithdraw throws SkrAccountMissing and the row waits.
 */
export async function buildCrankWithdrawIxs(a: { user: Address }): Promise<Instruction[]> {
  return [await buildWithdrawIx({ user: a.user })];
}

/** 12-02 (rent C): the user's SKR account does not exist, so the withdraw cannot be delivered; the row stays open (runWithdrawCrank). */
export class SkrAccountMissing extends Error {
  constructor(user: string) {
    super(`the SKR account of ${user} does not exist; the withdrawal waits for the user to create it`);
    this.name = "SkrAccountMissing";
  }
}

/** The permissionless withdraw after the cooldown, sent by the puller as fee payer. Returns the signature. Throws SkrAccountMissing (nothing sent) when the user's SKR account is missing. */
export async function crankWithdraw(user: Address): Promise<string> {
  const { value: account } = await rpc().getAccountInfo(await skrAta(user), { encoding: "base64", commitment: "confirmed" }).send();
  if (!account) throw new SkrAccountMissing(user);
  const puller = await pullerSigner();
  const { value: { blockhash, lastValidBlockHeight } } = await rpc().getLatestBlockhash().send();
  const ixs = await buildCrankWithdrawIxs({ user });
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(puller, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const tx = await signTransactionMessageWithSigners(message);
  assertIsTransactionWithBlockhashLifetime(tx);
  await sendAndConfirmByPolling(tx);   // 11-24: HTTP polling, not a websocket (lib/confirm.ts)
  return getSignatureFromTransaction(tx);
}

export type Position = { shares: bigint; stakedRaw: bigint; unstakingRaw: bigint; unstakeTs: bigint | null };

/** StakeConfig.share_price at 1e9 scale: the program's own price of one share in SKR, the only price the garden is drawn from. */
export async function sharePrice(): Promise<bigint> {
  return BigInt((await fetchStakeConfig(rpc(), STAKE_CONFIG)).data.sharePrice);
}

/** Read live from chain: staked amount = shares times the share price (9 decimals of scale). The reconciliation reads at `finalized` (review I6). */
export async function readPosition(user: Address, commitment?: Commitment): Promise<Position> {
  const config = commitment ? { commitment } : undefined;
  const [maybe, cfg] = await Promise.all([fetchMaybeUserStake(rpc(), await userStakePda(user), config), fetchStakeConfig(rpc(), STAKE_CONFIG, config)]);
  if (!maybe.exists) return { shares: 0n, stakedRaw: 0n, unstakingRaw: 0n, unstakeTs: null };
  const shares = BigInt(maybe.data.shares);
  return {
    shares,
    stakedRaw: (shares * BigInt(cfg.data.sharePrice)) / 1_000_000_000n,
    unstakingRaw: BigInt(maybe.data.unstakingAmount),
    unstakeTs: maybe.data.unstakeTimestamp ? BigInt(maybe.data.unstakeTimestamp) : null,
  };
}
