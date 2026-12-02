import { describe, it, expect } from "vitest";
import { assetAvailability } from "@/lib/asset-accounts";
import { SETUP_MINTS } from "@/lib/user-setup";
import { COINS } from "@/domain/coins";
import { KLEND, JLEND } from "@/lib/venues/addresses";

const without = (...m: string[]) => new Set<string>(SETUP_MINTS.filter((x) => !m.includes(x)));

describe("assetAvailability (12-02, rent C, owner ruling): which assets a planting may deliver to", () => {
  it("every account there: nothing missing, both venues for each lending asset", () => {
    expect(assetAvailability(new Set(SETUP_MINTS))).toEqual({ missing: [], venues: { USDC_LEND: ["kamino_klend", "jupiter_lend"], SOL_LEND: ["kamino_klend", "jupiter_lend"] } });
  });

  it("no account at all: every wallet coin and lending asset missing; SKR never (staked from the puller's own account)", () => {
    const a = assetAvailability(new Set());
    expect(a.missing).toEqual(["stORE", "hSOL", "cbBTC", "USDC_LEND", "SOL_LEND"]);
    expect(a.missing).not.toContain("SKR");
    expect(a.venues).toEqual({ USDC_LEND: [], SOL_LEND: [] });
  });

  it("a wallet coin by its own mint's account", () => {
    expect(assetAvailability(without(COINS.cbBTC.mint)).missing).toEqual(["cbBTC"]);
  });

  it("lending, per venue receipt: kToken missing leaves Jupiter Lend; fToken missing leaves Kamino; both missing: unavailable", () => {
    expect(assetAvailability(without(KLEND.USDC_LEND.collateralMint)).venues.USDC_LEND).toEqual(["jupiter_lend"]);
    expect(assetAvailability(without(KLEND.USDC_LEND.collateralMint)).missing).toEqual([]);
    expect(assetAvailability(without(JLEND.SOL_LEND.fTokenMint)).venues.SOL_LEND).toEqual(["kamino_klend"]);
    expect(assetAvailability(without(KLEND.SOL_LEND.collateralMint, JLEND.SOL_LEND.fTokenMint)).missing).toEqual(["SOL_LEND"]);
  });
});
