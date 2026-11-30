import { describe, it, expect } from "vitest";
import { walletUnstakesFrom, type StakeTx } from "@/lib/stake-proof";
import { getUnstakeInstructionDataEncoder } from "@/generated/staking/instructions/unstake";
import { WITHDRAW_DISCRIMINATOR } from "@/generated/staking/instructions/withdraw";
import { CANCEL_UNSTAKE_DISCRIMINATOR } from "@/generated/staking/instructions/cancelUnstake";
import { STAKE_DISCRIMINATOR } from "@/generated/staking/instructions/stake";

// 11-30 (Kimi share-gap scope C): the proof read from the user-stake account's history.
const U = "User1111111111111111111111111111111111111111";
const unstake = (shares: bigint) => { const data = new Uint8Array(getUnstakeInstructionDataEncoder().encode({ shares })); return { discriminator: data.slice(0, 8), data }; };
const bare = (d: Uint8Array) => ({ discriminator: d, data: d });
const tx = (signature: string, ts: number, ixs: StakeTx["ixs"], signers = [U], userSkrDeltaRaw = 0n): StakeTx => ({ signature, ts, signers, ixs, userSkrDeltaRaw });

describe("walletUnstakesFrom", () => {
  it("pairs each user-signed Unstake (exact shares from the instruction) with the next Withdraw and its SKR received", () => {
    const out = walletUnstakesFrom(U, [
      tx("W1", 300, [bare(WITHDRAW_DISCRIMINATOR)], [U], 12_000_000_000n),
      tx("S0", 100, [bare(STAKE_DISCRIMINATOR)]),
      tx("U1", 200, [unstake(10_149_384_111n)]),
    ]);
    expect(out).toEqual([{ unstakeSignature: "U1", shares: 10_149_384_111n, ts: 200, withdrawSignature: "W1", withdrawnRaw: 12_000_000_000n }]);
  });

  it("an Unstake cancelled before any Withdraw is dropped; one never withdrawn stays without a withdraw", () => {
    expect(walletUnstakesFrom(U, [tx("U1", 1, [unstake(5n)]), tx("C1", 2, [bare(CANCEL_UNSTAKE_DISCRIMINATOR)])])).toEqual([]);
    expect(walletUnstakesFrom(U, [tx("U1", 1, [unstake(5n)])])).toEqual([{ unstakeSignature: "U1", shares: 5n, ts: 1, withdrawSignature: null, withdrawnRaw: null }]);
  });

  it("transactions the user did not sign (Sprouts' puller, a crank) never count", () => {
    expect(walletUnstakesFrom(U, [tx("U1", 1, [unstake(5n)], ["Puller"]), tx("W1", 2, [bare(WITHDRAW_DISCRIMINATOR)], ["Puller"])])).toEqual([]);
    // the user's Unstake withdrawn by someone else: no proof of the user's own withdraw
    expect(walletUnstakesFrom(U, [tx("U1", 1, [unstake(5n)]), tx("W1", 2, [bare(WITHDRAW_DISCRIMINATOR)], ["Puller"])])[0].withdrawSignature).toBeNull();
  });

  it("two cycles give two proofs in time order", () => {
    const out = walletUnstakesFrom(U, [tx("W2", 40, [bare(WITHDRAW_DISCRIMINATOR)]), tx("U2", 30, [unstake(2n)]), tx("W1", 20, [bare(WITHDRAW_DISCRIMINATOR)]), tx("U1", 10, [unstake(1n)])]);
    expect(out.map((p) => [p.unstakeSignature, p.shares, p.withdrawSignature])).toEqual([["U1", 1n, "W1"], ["U2", 2n, "W2"]]);
  });
});
