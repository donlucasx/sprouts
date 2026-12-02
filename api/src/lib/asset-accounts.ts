import { COINS, LEND_ASSETS, type LendAsset, type LiveAsset } from "@/domain/coins";
import { AUTO_VENUES, type AutoVenue } from "@/domain/venues";
import { KLEND, JLEND } from "./venues/addresses";

/**
 * 12-02 (rent C, owner ruling): users always pay their own account rent. A planting never creates the user's coin or receipt account
 * any more (the puller paid ~0.002 SOL each, and a user who closed one was paid again the next time). The account must already exist:
 * a link, re-link or top-up creates it from the user's own SOL (user-setup.ts, Task 17a). The run reads which exist ONCE per wallet
 * (user-setup.ts existingSetupMints, one getMultipleAccounts over the 7 setup mints) and feeds this into the target, so the picker never
 * selects an asset it cannot deliver to (Kimi rent-C scope item 1: gate before build, never a quote burned on a build that fails).
 *
 * - SKR needs no user account: it is staked from the puller's own account. Always available.
 * - A wallet coin (stORE, hSOL, cbBTC): available when the user's classic ATA for its mint exists.
 * - A lending asset: per venue, by that venue's receipt ATA (K-Lend kToken, Jupiter Lend fToken). Available on the venues listed;
 *   unavailable when neither exists.
 */
export type AssetAvailability = { missing: LiveAsset[]; venues: Record<LendAsset, AutoVenue[]> };

const RECEIPT_MINT: Record<AutoVenue, (a: LendAsset) => string> = {
  kamino_klend: (a) => KLEND[a].collateralMint,
  jupiter_lend: (a) => JLEND[a].fTokenMint,
};
const WALLET_COINS = ["stORE", "hSOL", "cbBTC"] as const satisfies readonly LiveAsset[];

/** `present`: the setup mints whose classic ATA for the user exists. Pure. */
export function assetAvailability(present: ReadonlySet<string>): AssetAvailability {
  const missing: LiveAsset[] = WALLET_COINS.filter((c) => !present.has(COINS[c].mint));
  const venues = {} as Record<LendAsset, AutoVenue[]>;
  for (const a of LEND_ASSETS) {
    venues[a] = AUTO_VENUES.filter((v) => present.has(RECEIPT_MINT[v](a)));
    if (venues[a].length === 0) missing.push(a);
  }
  return { missing, venues };
}
