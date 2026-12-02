/**
 * Security R207 #3 (10-03): transactions built the way the API builds them, from the API's OWN builders (imported from api/src, not
 * copied), so a change to an API builder that the app's signer check does not follow fails app/tests/lib/sign.test.ts. The shape is
 * api/src/lib/user-tx.ts buildUserTransaction (and link/[code]'s, the same): v0, the wallet as fee payer, no lookup table, unsigned.
 * Only builders that never touch the network are imported (staking.ts and the routes read the chain; their instruction calls are
 * repeated here with the same arguments).
 */
import {
  address, appendTransactionMessageInstructions, compileTransaction, createNoopSigner, createTransactionMessage, getBase64EncodedWireTransaction,
  pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, type Address, type Blockhash, type Instruction,
} from '@solana/kit'
import { getCancelUnstakeInstructionAsync, getUnstakeInstructionAsync } from '../../../api/src/generated/staking'
import { GUARDIAN_POOL, SKR_MINT, SKR_STAKING_PROGRAM, STAKE_CONFIG, STAKE_VAULT } from '../../../api/src/lib/constants'
import { buildApproveOnceIxs, buildRevokeDelegationIx, buildRevokePlan, delegationPda } from '../../../api/src/lib/subscriptions'
import { leashPda, userStakePda } from '@/lib/sign'

export const USER = address('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM')
export const OTHER = address('7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU')
export const PULLER = address('HJCJKRQLV2HVKfe3sFdTF5jjBY1xfWgnK8cLcjH7qnHd') // the production puller (app sign.ts PULLER)
export const ATTACKER = address('HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH')
const BLOCKHASH = 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N' as Blockhash

/** buildUserTransaction's shape, with the fee payer a parameter so a test can build one for someone else. */
export function wire(ixs: Instruction[], feePayer: Address = USER): string {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: BLOCKHASH, lastValidBlockHeight: 1n }, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  )
  return getBase64EncodedWireTransaction(compileTransaction(message))
}

/** api/src/lib/staking.ts buildUnstakeIx, same arguments (its userStakePda is the API's; the app derives the same address). */
export async function unstakeIx(shares: bigint, user: Address = USER, position?: Address): Promise<Instruction> {
  return getUnstakeInstructionAsync({
    user: createNoopSigner(user), stakeConfig: STAKE_CONFIG, guardianPool: GUARDIAN_POOL, userStake: position ?? ((await userStakePda(user)) as Address),
    stakeVault: STAKE_VAULT, mint: SKR_MINT, shares, program: SKR_STAKING_PROGRAM,
  }) as Promise<Instruction>
}

/** api/src/lib/staking.ts buildCancelUnstakeIx, same arguments. */
export async function cancelIx(user: Address = USER, position?: Address): Promise<Instruction> {
  return getCancelUnstakeInstructionAsync({
    user: createNoopSigner(user), stakeConfig: STAKE_CONFIG, guardianPool: GUARDIAN_POOL, userStake: position ?? ((await userStakePda(user)) as Address),
    stakeVault: STAKE_VAULT, program: SKR_STAKING_PROGRAM,
  }) as Promise<Instruction>
}

/** link/[code] GET: approve once at $5 a day (DAILY_CAP_RAW), optionally the first link of a wallet with no USDC account, or a re-link.
 *  12-02: to this wallet's leash PDA by default (the app refuses a puller link since the audit's "Leash only" ruling). */
export async function linkIxs(o: { capRaw?: bigint; existingInitId?: bigint; createAta?: boolean; revokeOld?: boolean; delegatee?: Address; reapprove?: boolean; startTs?: bigint } = {}): Promise<Instruction[]> {
  const ixs = (await buildApproveOnceIxs({ delegator: USER, delegatee: o.delegatee ?? ((await leashPda(USER, USER)) as Address), startTs: o.startTs, capRaw: o.capRaw ?? 5_000_000n, nonce: 42n, existingInitId: o.existingInitId, createAta: o.createAta, reapprove: o.reapprove })) as Instruction[]
  if (o.revokeOld) ixs.unshift(buildRevokeDelegationIx({ delegator: USER, delegationPda: await delegationPda({ delegator: USER, delegatee: PULLER, nonce: 7n }) }) as Instruction)
  return ixs
}

/** revoke/[wallet] GET: revoke the delegation, then the authority. */
export async function revokeIxs(): Promise<Instruction[]> {
  // 11-29 (revoke ends only Sprouts' access): with no other app on the authority (an empty list) it is closed too: [own delegation, authority].
  // Without `list` the builder reads the chain, which tests never do (a failed read keeps the authority: one instruction).
  return (await buildRevokePlan({ delegator: USER, delegationPda: await delegationPda({ delegator: USER, delegatee: PULLER, nonce: 42n }), list: async () => [] })).ixs as Instruction[]
}
