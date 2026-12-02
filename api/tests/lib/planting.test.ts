import { describe, it, expect } from "vitest";
import { address } from "@solana/kit";
import { PLANTING_CU_LIMIT } from "@/lib/planting";
import * as planting from "@/lib/planting";

const USER = address("52vzF8A1qEL7qTY7HiRnvTrXSMN4FkTANZ1DYKQBiF6e");

// 12-02 (rent C, owner ruling): the puller no longer creates the user's coin account (it used to, paying ~0.002 SOL each time).
describe("rent C: no puller-paid user coin account", () => {
  it("coinAccountInstructions is gone", () => {
    expect("coinAccountInstructions" in planting).toBe(false);
  });
});

import { skrChangeFromMeta } from "@/lib/planting";

// Security audit R207 #2: the SKR remainder is read from the confirmed transaction's own balances, the puller's SKR only, so other
// owners and other mints in the same transaction do not count.
describe("skrChangeFromMeta", () => {
  const SKR = "SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3";
  const PULLER = "9H7ChDC2o32wC8jcpVDjLGQhwyx1hmLW1fiCjsjUuzFm";
  const bal = (owner: string, amount: string, mint = SKR) => ({ mint, owner, uiTokenAmount: { amount } });
  it("is post minus pre for the puller's SKR, ignoring other owners and mints", () => {
    const meta = {
      preTokenBalances: [bal(PULLER, "5000"), bal(USER, "10"), bal(PULLER, "999", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")],
      postTokenBalances: [bal(PULLER, "5250"), bal(USER, "999999"), bal(PULLER, "0", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")],
    };
    expect(skrChangeFromMeta(meta, PULLER)).toBe(250n);
    expect(skrChangeFromMeta({ preTokenBalances: [], postTokenBalances: [bal(PULLER, "40")] }, PULLER)).toBe(40n); // account created in the transaction
    expect(skrChangeFromMeta({ preTokenBalances: [bal(PULLER, "500")], postTokenBalances: [bal(PULLER, "300")] }, PULLER)).toBe(-200n); // a carry drew more than the swap left
  });
  it("throws when the puller's SKR account is not in the transaction at all", () => {
    expect(() => skrChangeFromMeta({ preTokenBalances: [bal(USER, "1")], postTokenBalances: null }, PULLER)).toThrow(/no SKR account/);
  });
});

// Review 10-07 (audits/sol-legs, Kimi F4): the limit must cover the highest leashed measurement + 75,000 (Task 12's rule). The
// highest so far: SOL_LEND on Jupiter Lend, 238,591 units (10-06, audits/sol-legs record). Re-measure and raise this floor together.
describe("PLANTING_CU_LIMIT", () => {
  it("covers the highest measured leashed planting plus the 75,000 margin", () => {
    expect(PLANTING_CU_LIMIT).toBeGreaterThanOrEqual(238_591 + 75_000);
  });
  it("Task 15b (Kimi gate 3): covers the worst SOL lending planting with the fee transfer and the fee account create, plus 75,000", () => {
    // Mainnet simulations 11-19 (read-only): the fee transfer 76 CU, the fee wallet's USDC account create when absent 15,018 CU; the
    // worst SOL lending planting ever measured 238,591 (J-Lend, 10-06), so 238,591 + 15,018 + 76 + 75,000 = 328,685 -> 330,000.
    expect(PLANTING_CU_LIMIT).toBeGreaterThanOrEqual(238_591 + 15_018 + 76 + 75_000);
    expect(PLANTING_CU_LIMIT % 10_000).toBe(0);
  });
  it("stays under Solana's 1.4M per-transaction ceiling", () => {
    expect(PLANTING_CU_LIMIT).toBeLessThanOrEqual(1_400_000);
  });
});
