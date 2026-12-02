import {
  address, pipe, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions, compressTransactionMessageUsingAddressLookupTables, signTransactionMessageWithSigners,
  getBase64EncodedWireTransaction, getSignatureFromTransaction, fetchAddressesForLookupTables, assertIsTransactionWithBlockhashLifetime, getTransactionEncoder, type Address, type Instruction, type TransactionSigner,
} from "@solana/kit";
import { sendAndConfirmByPolling } from "./confirm";
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS, getCreateAssociatedTokenIdempotentInstruction, getTransferInstruction } from "@solana-program/token";
import { getQuote, getSwapInstructions, checkSwapInstructions, checkQuoteMints, JUPITER_AGGREGATOR, JupiterRateLimited } from "./jupiter";
import { buildTransferRecurringIx } from "./subscriptions";
import { buildStakeIx, sharePrice, skrAta } from "./staking";
import { klendRate, klendMinOut, buildKlendDepositIxs, checkKlendDepositInstructions } from "./venues/klend";
import { jlendRate, jlendShares, PRICE_SCALE as JL_PRICE_SCALE, buildJlendDepositIxs, checkJlendDepositInstructions, JL_EXPECTED_LEFTOVER } from "./venues/jlend";
import { KLEND, JLEND } from "./venues/addresses";
import { leashLegOf, legAccounts, legRate, readReceipt, buildPullIx, buildSettleIx, checkLeashInstructions, floorRaw, LEG_SPEC, priceSourceFor, sponsoredPriceRefusal, postedPriceRefusal, type LeashLegByte } from "./leash";
import { buildPriceUpdate, readPostedPrice, readSponsoredPrice, sendPriceTxs, CONF_CAP_BPS, FRESH_MARGIN_S, type ParsedPrice } from "./pyth";
import type { Simulation } from "./plant-run";
import { pullerSigner } from "./puller";
import { rpc } from "./rpc";
import { config } from "./config";
import { USDC_MINT, SKR_MINT, WSOL_MINT, LEASH_PROGRAM, SUBSCRIPTIONS_PROGRAM, SKR_STAKING_PROGRAM, KLEND_PROGRAM, JLEND_PROGRAM, PYTH_RECEIVER } from "./constants";
import { COINS, isLendAsset, type Asset, type LendAsset, type LiveAsset } from "@/domain/coins";
import type { AutoVenue } from "@/domain/venues";
import type { CarryKind } from "@/db/types";


/**
 * The account a wallet-held coin needs before the swap: the user's own token account for that mint, created if missing
 * (Jupiter assumes a custom destination exists). Idempotent, so an existing account is not an error; the puller pays the rent,
 * about 0.002 SOL, once per user per coin. An SKR leg needs nothing: it is staked from the puller's own account.
 */
export async function coinAccountInstructions(a: { asset: Asset; payer: TransactionSigner; user: Address }): Promise<Instruction[]> {
  const coin = COINS[a.asset];
  if (coin.held !== "wallet") return [];
  const [ata] = await findAssociatedTokenPda({ owner: a.user, mint: coin.mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return [getCreateAssociatedTokenIdempotentInstruction({ payer: a.payer, ata, owner: a.user, mint: coin.mint })];
}

/**
 * R266, contracts 3.2: the Jupiter platform fee rides only on the four coin legs. A lending leg's quote carries no platformFeeBps and
 * its swap no feeAccount: Jupiter answers 400 "platformFee must be greater than 0 when feeAccount is set" (Claude audit F1), which the
 * run used to turn into a charged SKR planting. Task 15: a lending leg that pays a fee (COINS feeBps 50) pays it as one pinned USDC
 * transfer (lendFeeInstructions), never as a swap fee, so this answers {} for every lending asset whatever its feeBps.
 */
export async function swapFeeParams(asset: LiveAsset): Promise<{ platformFeeBps?: number; feeAccount?: Address }> {
  const bps = COINS[asset].feeBps;
  if (bps === 0 || isLendAsset(asset)) return {};
  const [feeAccount] = await findAssociatedTokenPda({ owner: address(config().feeWallet), mint: USDC_MINT, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return { platformFeeBps: bps, feeAccount };
}

/** Task 15: the lending fee, 0.5% of the pull in USDC raw, floored (a pull under 200 raw pays 0 and carries no transfer). */
export const LEND_FEE_BPS = 50n;
export const lendFeeRaw = (pullRaw: bigint): bigint => (pullRaw * LEND_FEE_BPS) / 10_000n;
/** The lending assets whose pull pays lendFeeRaw: USDC lending (Task 15) and SOL lending (Task 15b, before its swap, with adaptive slippage). */
export const LEND_FEE_ASSETS: ReadonlySet<LiveAsset> = new Set<LiveAsset>(["USDC_LEND", "SOL_LEND"]);
/** The one fee transfer checkPlantingInstructions accepts (Task 15): from `source` to `destination` (owned by `owner`), exactly `amountRaw`. */
export type LendFeePin = { source: Address; destination: Address; owner: Address; amountRaw: bigint };

/**
 * Task 15: a lend leg's fee, reusable by any leg in LEND_FEE_ASSETS. The transfer (Token program, tag 3) moves `feeRaw` from the
 * puller's USDC float to the fee wallet's USDC account; the caller places it after the pull and before the leg's body. The fee
 * wallet's account is created idempotently (puller pays, ATA slot) only when the chain has no account there, so a closed or never
 * created account heals itself (design review #10); never dropped to save bytes (Kimi plan review #6: the remedy is the ALT).
 * Nothing at all is built when feeRaw is 0. `pin` is what the allowlist holds the transaction to.
 */
export async function lendFeeInstructions(a: { puller: TransactionSigner; pullerUsdc: Address; feeRaw: bigint }): Promise<{ pin: LendFeePin; create: Instruction | null; transfer: Instruction | null }> {
  const owner = address(config().feeWallet);
  const feeAta = await ataOf(owner, USDC_MINT);
  const pin: LendFeePin = { source: a.pullerUsdc, destination: feeAta, owner, amountRaw: a.feeRaw };
  if (a.feeRaw <= 0n) return { pin, create: null, transfer: null };
  const info = await rpc().getAccountInfo(feeAta, { encoding: "base64", commitment: "confirmed" }).send();
  const create = info.value ? null : getCreateAssociatedTokenIdempotentInstruction({ payer: a.puller, ata: feeAta, owner, mint: USDC_MINT });
  const transfer = getTransferInstruction({ source: a.pullerUsdc, destination: feeAta, authority: a.puller, amount: a.feeRaw });
  return { pin, create, transfer };
}

export const SWAP_MAX_ACCOUNTS: Record<LiveAsset, number> = { SKR: 24, stORE: 24, USDC_LEND: 24, SOL_LEND: 24, hSOL: 24, cbBTC: 24 };   // SOL_LEND PROVISIONAL(S1)
const MAX_TX_BYTES = 1232;
/** The swap slippage every leg asks Jupiter for; ruling A may only tighten it on a leashed coin leg, never loosen it. */
export const SWAP_SLIPPAGE_BPS = 100;
/**
 * 11-27 (Kimi pace scope item 3): a planting quote older than this when its swap instructions come back is taken again (with every
 * quote check) before anything is built from it; the run's Jupiter pace and 429 window waits can now hold a call for many seconds.
 */
export const QUOTE_MAX_AGE_MS = 10_000;
/** After this many stale rounds in a row the build gives up as "jupiter busy" (the hourly rescue and the next run try again). */
export const QUOTE_MAX_ROUNDS = 3;

/**
 * Ruling A as corrected (Task 12, security scan of 5caa060): the swap slippage of a leashed coin leg, so its on-chain minimum is
 * max(expected less 100 bps, floor + 1). Null when the route's expected output is under the floor (the leg skips: "route under
 * floor"). Otherwise min(100, roomBps), roomBps = floor((expected - floor - 1) x 10_000 / expected), at least 0. Capped at 100 so the
 * floor can only TIGHTEN the swap: more than 100 bps would open a sandwich window down to the floor. With roomBps,
 * floor(expected x (10_000 - bps) / 10_000) >= floor + 1 (one raw unit above the floor absorbs Jupiter's rounding of
 * otherAmountThreshold, which checkQuoteSlippage allows 1 below), and never above expected.
 */
export function leashSwapSlippageBps(expectedRaw: bigint, floorRaw: bigint): number | null {
  if (expectedRaw <= 0n || expectedRaw < floorRaw) return null;
  const room = expectedRaw - floorRaw - 1n;
  const roomBps = room <= 0n ? 0 : Number((room * 10_000n) / expectedRaw);
  return Math.min(SWAP_SLIPPAGE_BPS, roomBps);
}

/**
 * Task 15b: the least swap output S (lamports into the puller's WSOL) whose venue min_out reaches the leash floor F, carry not
 * counted (as on SKR). Each venue's min_out is inverted in its own order of rounding:
 * - Kamino, klendMinOut(S) = floor(floor(S x rd / rn) x 9_998 / 10_000): the shave is undone first, A = ceil(F x 10_000 / 9_998),
 *   then the rate, S = ceil(A x rn / rd).
 * - Jupiter Lend, shares(S) - 1 with shares = floor(floor(S x 9_998 / 10_000) x 1e12 / rn): the rate first with the user's one-share
 *   shortfall, B = ceil((F + 1) x rn / 1e12), then the shave, S = ceil(B x 10_000 / 9_998).
 * Each closed form is exact (min_out(S) >= F > min_out(S - 1), golden-tested); a step up of at most 3 guards the rounding, else it throws.
 */
export function solLendSwapFloor(venue: AutoVenue, floorRaw: bigint, rate: { rn: bigint; rd: bigint }): bigint {
  if (rate.rn <= 0n || rate.rd <= 0n) throw new Error(`SOL_LEND swap floor: the ${venue} rate ${rate.rn}/${rate.rd} is not positive`);
  if (floorRaw < 0n) throw new Error(`SOL_LEND swap floor: the floor ${floorRaw} is negative`);
  const minOut = (x: bigint) => (venue === "kamino_klend" ? klendMinOut(x, rate) : jlendShares(x, rate.rn) - 1n);
  let s: bigint;
  if (venue === "kamino_klend") {
    const a = (floorRaw * 10_000n + 9_997n) / 9_998n;   // ceil, inline (see swapFloor below: no ceilDiv helper in this file)
    s = (a * rate.rn + rate.rd - 1n) / rate.rd;
  } else {
    const b = ((floorRaw + 1n) * rate.rn + JL_PRICE_SCALE - 1n) / JL_PRICE_SCALE;
    s = (b * 10_000n + 9_997n) / 9_998n;
  }
  for (let i = 0; i < 3 && minOut(s) < floorRaw; i++) s += 1n;
  if (minOut(s) < floorRaw) throw new Error(`SOL_LEND swap floor: no swap output near ${s} reaches the ${venue} floor ${floorRaw}`);
  return s;
}

/** Review fix 1 (11-19 ruling): the margin SOL lending's adaptive slippage aims above its swap floor, in bps of the floor. */
export const SOL_LEND_AIM_MARGIN_BPS = 2n;
/**
 * Review fix 1: SOL lending's slippage aims at ceil(swapFloor x (1 + 2 bp)) instead of swapFloor itself, so a small move of the
 * re-quote or of Pyth between build and landing does not fail the planting. Same cap (never above 100 bps). When the route cannot fit
 * the margin (expected under the aim), it falls back to aiming at swapFloor exactly (today's behaviour), never below it; null only
 * when the route is under swapFloor itself ("route under floor"). Coin legs keep leashSwapSlippageBps unchanged.
 */
export function solLendSwapSlippageBps(expectedRaw: bigint, swapFloor: bigint): number | null {
  const aim = (swapFloor * (10_000n + SOL_LEND_AIM_MARGIN_BPS) + 9_999n) / 10_000n;   // ceil, inline
  return leashSwapSlippageBps(expectedRaw, aim) ?? leashSwapSlippageBps(expectedRaw, swapFloor);
}

/**
 * 12-02 (Kimi discord-fixes scope 2, Fix C, his "go"): coin legs (SKR, stORE, hSOL, cbBTC) aim COIN_AIM_MARGIN_BPS above their floor
 * too, like SOL lending. From 11-30 the leash's "route under floor" skips went from 0-2 a day to 12-17 (23 wallets, almost all SKR),
 * missing by a median 0.005%: the slippage came from the first quote, the minimum from the re-quote a moment later. Same fallback:
 * a route that cannot fit the margin aims at the floor exactly; null only when the route is under the floor itself.
 */
export const COIN_AIM_MARGIN_BPS = 2n;
export function coinSwapSlippageBps(expectedRaw: bigint, floorRaw: bigint): number | null {
  const aim = (floorRaw * (10_000n + COIN_AIM_MARGIN_BPS) + 9_999n) / 10_000n;   // ceil, inline
  return leashSwapSlippageBps(expectedRaw, aim) ?? leashSwapSlippageBps(expectedRaw, floorRaw);
}

/** The placeholder lookup-table address `measureAlt` compresses against (not on chain; never sent). */
export const MEASURE_ALT = address("SproutsA1tMeasure11111111111111111111111111");
/**
 * Task 12 Step 4 (10-05, the owner's leashed run on mainnet, legs 1,2,3,6,7): the highest leashed `units=` was 146,757 (stORE);
 * + 75_000 for the leash (pull + settle; Task 6's 72.6k worst case at 3,000 users, ruling B), rounded up to the next 10,000.
 * 10-06 ~23:1x PDT, legs 4/5 (SOL lending) switched on and re-measured leashed (Saga 887d, limit raised locally to 400k): highest
 * 238,591 (SOL_LEND jupiter_lend); at 230,000 about half the SOL builds ran out of compute. Same rule: 238,591 + 75,000 -> 320,000.
 * Task 15b (Kimi gate 3), 11-19 read-only mainnet simulations: the SOL lending fee transfer costs 76 CU, the fee wallet's USDC account
 * create (only when absent) 15,018. Leashed SOL lending plantings with the fee (the account present, so no create) measured
 * 148,752..221,750 units over 17 simulations (highest 221,750, J-Lend); with a create that is at most 236,768. The limit is derived
 * from the worst SOL lending planting ever measured (238,591, 10-06, pre-fee) plus the create and the transfer:
 * 238,591 + 15,018 + 76 = 253,685, + 75,000 = 328,685, rounded up to the next 10,000 -> 330,000.
 */
export const PLANTING_CU_LIMIT = 330_000;

export type BuiltPlanting = {
  tx: Awaited<ReturnType<typeof signTransactionMessageWithSigners>>;
  signature: string; expectedOutRaw: bigint; minOutRaw: bigint; lookupTables: Address[]; lastValidBlockHeight: bigint;
  /** Where the delivery guard reads: the user's ATA (wallet coin), the user's receipt ATA (lending), the puller's SKR float (SKR). */
  deliveryAccount: Address;
  /** Puller accounts whose fall the guards bound: the USDC float (every leg, T9 review I2), the WSOL float (SOL lending), the jl account that must end closed. */
  watched: Address[];
  /**
   * Task 11 review I1: the puller's three pooled floats, watched on EVERY leg (each may fall by at most this leg's own carry of that
   * kind): the USDC pull receiver, the WSOL swap output, the SKR stake source. `skrFloat` is null on an SKR leg, where that account
   * is the delivery account and deliveryShortfall bounds it.
   */
  usdcFloat: Address; wsolFloat: Address; skrFloat: Address | null;
  asset: LiveAsset; venue: AutoVenue | null; leg: LeashLegByte | null; preRaw: bigint | null;
  leashMinOutRaw: bigint | null;
  /** The leash floor this build was checked against (leashed legs), in the leg's receipt units; null unleashed. */
  leashFloorRaw: bigint | null;
  pullerJl: Address | null; jlLeftover: 0n | 1n | null; cleanup: Instruction[]; carryIn: Partial<Record<CarryKind, bigint>>; sizeBytes: number;
  /** A posted price's pre-tx sizes (the go-live gate prints them); empty when nothing was posted. */
  priceTxBytes: number[];
  /** Task 15 / 15b: the lending fee this planting sends to the fee wallet, USDC raw (USDC and SOL lending: lendFeeRaw(pull), maybe 0); absent on every coin leg. */
  feeRaw?: bigint;
  /** The posted account as re-read after the pre-txs landed (the run re-checks its age right before the send); null when nothing landed. */
  postedPrice: ParsedPrice | null;
};

const ataOf = async (owner: Address, mint: Address) => (await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];

export type PlantingInput = { delegator: Address; user: Address; asset: LiveAsset; venue: AutoVenue | null; pullRaw: bigint; delegationPda: Address; leashed: boolean; carryIn: Partial<Record<CarryKind, bigint>>; jlLeftover?: 0n | 1n; priceOpts?: { waitS?: number; confCapBps?: number; maxAgeS?: number }; measureAlt?: Address[];
  /** The go-live gate's --size-only: a posted price is built and sized but NOT sent (no account exists, so the result cannot be simulated). measureAlt implies it. */
  dryPost?: boolean };

/**
 * Contracts 3.2: one v0 transaction the puller signs alone. Order: compute budget, every ATA create, [Pyth post_update], the leash
 * pull (or today's transferRecurring for an old link), [Jupiter swap], [venue deposit], [SKR stake], [the leash settle]. The whole
 * pull goes in (the 3-cent network fee is not withheld). Nothing from the network is signed unchecked: the Jupiter response, the
 * venue instructions and the leash pair are each checked; a leash min_out under the program's floor is refused here (no send).
 *
 * A posted price (SKR, contracts 10 item 15) is the one thing sent during a build: its puller-paid pre-txs land before the floor is
 * computed. From then on any refusal reclaims the fresh price account (best effort) before it throws, so a skipped leg leaves no rent
 * behind; on success the reclaim is `cleanup`, sent after the planting (cleanupPlanting).
 */
export async function buildPlantingTx(a: PlantingInput): Promise<BuiltPlanting> {
  for (let round = 1; ; round++) {
    const posted: { reclaim: Instruction[] } = { reclaim: [] };
    try {
      return await composePlanting(a, posted);
    } catch (e) {
      if (posted.reclaim.length) await sendPullerIxs(posted.reclaim, "reclaim of the posted price after a refused build");
      // 11-28 (Kimi fix 3, StalePrice 6018): the posted price aged while Jupiter answered: post a fresh one through the same path
      // (a whole new build: the floor, the quote and the swap minimum all come from the price, so none of them is reused).
      if (e instanceof PostedPriceAged && round <= PRICE_REPOSTS) {
        console.log(`planting ${a.asset} for ${a.delegator}: ${e.message}; posting a fresh price (re-post ${round} of ${PRICE_REPOSTS})`);
        continue;
      }
      throw e;
    }
  }
}

/**
 * 11-28 (Kimi Jupiter re-assessment fix 3; leash StalePrice 6018 seen 11-27/11-28): the price is posted BEFORE the quote, and the
 * quote, the slippage re-quote and the swap instructions wait their turns in the Jupiter lane (and 429 waits), so the posted price
 * can age past the program's max_age_s before the planting is simulated and sent. After the swap instructions come back, a posted
 * price with less than POST_SWAP_HEADROOM_S left under the usable age (the leg's on-chain max_age_s - FRESH_MARGIN_S, the bound the
 * pre-send check applies) is not used: the build is redone with a fresh post, at most PRICE_REPOSTS times; still aged, the leg skips
 * (nothing is sent with a price the program would refuse). The headroom covers what follows: the lookup tables, the blockhash, the
 * signing, the simulation, the claim and the pre-send check.
 */
export const POST_SWAP_HEADROOM_S = 10;
export const PRICE_REPOSTS = 1;
export class PostedPriceAged extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PostedPriceAged";
  }
}
/** Whether a posted price `ageS` old (after the swap) leaves the send its headroom under the leg's max age. */
export function postedPriceTooOldAfterSwap(ageS: number, maxAgeS: number): boolean {
  return ageS >= maxAgeS - FRESH_MARGIN_S - POST_SWAP_HEADROOM_S;
}

async function composePlanting(a: PlantingInput, posted: { reclaim: Instruction[] }): Promise<BuiltPlanting> {
  const lend = isLendAsset(a.asset);
  if (lend !== (a.venue !== null)) throw new Error(`${a.asset} with venue ${a.venue}: a lending leg needs a venue and a coin leg takes none`);
  const puller = await pullerSigner();
  const coin = COINS[a.asset];
  // T9 review M3 (fix round 1): a negative carry would shrink a deposit or stake below what the leg's numbers assume; refuse it.
  for (const [k, v] of Object.entries(a.carryIn)) if (v !== undefined && v < 0n) throw new Error(`${a.asset}: carry ${k} ${v} is negative`);
  const carry = (k: CarryKind) => a.carryIn[k] ?? 0n;
  const pullerUsdc = await ataOf(puller.address, USDC_MINT);
  const pullerWsol = await ataOf(puller.address, WSOL_MINT);
  const leg = a.leashed ? leashLegOf(a.asset, a.venue) : null;
  // Task 15 / 15b: the lending fee (USDC and SOL lending), taken from the pull right after it (before the swap or the deposit).
  const feeRaw = LEND_FEE_ASSETS.has(a.asset) ? lendFeeRaw(a.pullRaw) : null;
  // Task 15b: a lending leg reads its venue rate ONCE, here: the floor, SOL lending's swap floor and the deposit all use this read.
  const venueRate: { rn: bigint; rd: bigint } | null = a.venue === "kamino_klend" ? await klendRate(a.asset as LendAsset) : a.venue === "jupiter_lend" ? await jlendRate(a.asset as LendAsset) : null;

  // 2b. The price the leash reads (leashed priced legs only): the leg's sponsored account while fresh, else (SKR, the only "post"
  // answer since 10-05, contracts 10 item 15) a fresh post.
  let price: ParsedPrice | null = null;
  let priceAccount: Address | undefined;
  let postIx: Instruction | null = null;
  let cleanup: Instruction[] = [];
  let priceTxBytes: number[] = [];
  let postedPrice: ParsedPrice | null = null;
  if (leg !== null) {
    // `priceOpts` (additive, T8 carry): the run passes the leg's on-chain conf_cap_bps / max_age_s from its one readLeashConfig() and
    // waitS 0 once it has waited for the feed itself (once per feed per run, Task 11). Absent: the shipped defaults and a 60 s wait.
    const src = await priceSourceFor(leg, undefined, a.priceOpts?.waitS ?? 60, { ...(a.priceOpts?.confCapBps !== undefined ? { confCapBps: a.priceOpts.confCapBps } : {}), ...(a.priceOpts?.maxAgeS !== undefined ? { maxAgeS: a.priceOpts.maxAgeS } : {}) });
    if (src.kind === "sponsored") {
      priceAccount = src.account;
      price = await readSponsoredPrice(src.account);
      // T9 review M5: the floor is computed from this SECOND read of the account; it is checked exactly as the first was.
      const why = sponsoredPriceRefusal(leg, price, { ...(a.priceOpts?.confCapBps !== undefined ? { confCapBps: a.priceOpts.confCapBps } : {}), ...(a.priceOpts?.maxAgeS !== undefined ? { maxAgeS: a.priceOpts.maxAgeS } : {}) });
      if (why) throw new Error(`${a.asset}: the sponsored price read for the floor ${why}; the leg skips today`);
    }
    if (src.kind === "post") {
      // Judged on Hermes's answer under the leg's on-chain age and cap BEFORE anything is sent (buildPriceUpdate refuses a stale or
      // over-cap price), then landed, then the account itself re-read and judged again: the floor below is computed from that read.
      const cfg = { maxAgeS: a.priceOpts?.maxAgeS ?? LEG_SPEC[leg].maxAgeS, confCapBps: a.priceOpts?.confCapBps ?? CONF_CAP_BPS };
      const u = await buildPriceUpdate({ puller, feedId: src.feedId, ...cfg });
      priceAccount = u.account;
      postIx = u.postIx;
      priceTxBytes = u.preTxBytes;
      if (a.dryPost || a.measureAlt) {
        price = u.price;   // sizing only: nothing is sent, so no account exists and there is nothing to reclaim
      } else {
        try {
          await sendPriceTxs(u.preTxs);
        } catch (e) {
          // A pre-tx failed after an earlier one may have landed: close the VAA account and reclaim the price account, each alone.
          for (const ix of u.rescueIxs) await sendPullerIxs([ix], "rescue of a half-posted price");
          throw new Error(`${a.asset}: posting the price failed: ${e instanceof Error ? e.message : String(e)}; the leg skips today`);
        }
        posted.reclaim = u.closeIxs;
        cleanup = u.closeIxs;
        price = await readPostedPrice(u.account);
        const why = postedPriceRefusal(leg, price, cfg);
        if (why) throw new Error(`${a.asset}: the posted price ${why}; the leg skips today`);
        postedPrice = price;
      }
    }
  }

  // The leash floor (contracts 2.8), computed BEFORE the swap: a leashed coin leg's swap minimum is derived from it (ruling A, Task 12).
  let floor: bigint | null = null;
  let skrSharePrice: bigint | null = null;
  if (leg !== null) {
    const spec = LEG_SPEC[leg];
    const { rn, rd } = venueRate ?? (await legRate(leg));
    if (leg === 0) skrSharePrice = rn;   // legRate(0) = { rn: sharePrice(), rd: 1e9 }: one read for the floor and the shares
    floor = floorRaw({ leg, amountRaw: a.pullRaw, rn, rd, priceLow: price ? price.price - price.conf : null, exponent: price ? price.exponent : null, feeBps: spec.feeBps, tolBps: spec.tolBps, underlyingDecimals: spec.decimals });
  }
  // The floor in the swap's own output units (leashed swap legs; USDC lending has no swap, its floor is on the deposit).
  // Wallet coins: the receipt IS the swap output. SKR: leash min_out = out x 1e9 / sharePrice - 1 >= floor  <=>  out >= ceil((floor + 1) x sharePrice / 1e9).
  // SOL lending (Task 15b): the least swap output whose venue min_out reaches the floor (solLendSwapFloor; carry not counted, as on SKR).
  // With the fee out first the swap gets 99.5% of the pull and must still land 98.5% of it, so a fixed 100 bps swap would sit under the
  // floor (0.995 x 0.99 x 0.9998 < 0.985, Kimi HIGH-1): the coin legs' adaptive slippage below tightens it to fit.
  const swapFloor: bigint | null = floor === null || a.asset === "USDC_LEND" ? null
    : a.asset === "SOL_LEND" ? solLendSwapFloor(a.venue as AutoVenue, floor, venueRate as { rn: bigint; rd: bigint })
    : a.asset === "SKR" ? ((floor + 1n) * (skrSharePrice as bigint) + 999_999_999n) / 1_000_000_000n : floor;   // ceil, written inline: a ceilDiv helper here broke next build's page-data step (minifier), 10-04

  const atas: Instruction[] = [...(await coinAccountInstructions({ asset: a.asset, payer: puller, user: a.user }))];
  if (a.asset === "SOL_LEND") atas.push(getCreateAssociatedTokenIdempotentInstruction({ payer: puller, ata: pullerWsol, owner: puller.address, mint: WSOL_MINT }));
  const lendFee = feeRaw === null ? null : await lendFeeInstructions({ puller, pullerUsdc, feeRaw });
  if (lendFee?.create) atas.push(lendFee.create);
  const body: Instruction[] = [];
  // The venue builders' ATA creates move to the ATA slot (contracts 3.2 step 2); Jupiter's own setup stays where Jupiter put it.
  const isCreate = (ix: Instruction) => ix.programAddress === ASSOCIATED_TOKEN_PROGRAM_ADDRESS;
  const venueIxs = (v: Instruction[]) => { atas.push(...v.filter(isCreate)); body.push(...v.filter((ix) => !isCreate(ix))); };
  // T9 review I2: the puller's USDC is watched on EVERY leg. On a swap leg it may not fall (the swap spends exactly the pull, so its
  // input is bound to pullRaw and cannot drain the pooled float); on USDC lending it may fall by this user's USDC carry only.
  // Review I1 (fix round 1): the WSOL and SKR floats too, on every leg: a forged route could spend them as its input or close the wSOL.
  const pullerSkr = await skrAta(puller.address);
  const watched: Address[] = [pullerUsdc, pullerWsol, ...(a.asset === "SKR" ? [] : [pullerSkr])];
  let lookupTables: Address[] = [];
  let expectedOutRaw = 0n;
  let swapMin = 0n;

  // 4. The swap: every leg but USDC lending. A lending leg's swap carries no fee (R266, swapFeeParams); SOL lending swaps the pull
  // less its fee (Task 15b), so the USDC float moves by +pull -fee -(pull - fee) = 0.
  if (a.asset !== "USDC_LEND") {
    const fee = await swapFeeParams(a.asset);
    // Step 0 (T9) kept in the composition: every swap has a pinned destination chosen by what the leg holds, never by fallthrough.
    // A venue-held leg swaps only as SOL_LEND (into the puller's WSOL, then the venue deposit); any other venue-held leg is refused.
    const destination = coin.held === "wallet" ? await ataOf(a.user, coin.mint) : coin.held === "staked" ? await skrAta(puller.address)
      : a.asset === "SOL_LEND" ? pullerWsol : (() => { throw new Error(`${a.asset}: a venue-held leg other than SOL lending never swaps`); })();
    const quoteArgs = { inputMint: USDC_MINT, outputMint: coin.mint, amountRaw: a.pullRaw - (feeRaw ?? 0n), maxAccounts: SWAP_MAX_ACCOUNTS[a.asset], onlyDirectRoutes: a.asset === "SKR", ...(fee.platformFeeBps ? { platformFeeBps: fee.platformFeeBps } : {}) };
    // Review fix 2: on SOL lending the quote must spend exactly the amount asked for (pull less fee), else the pooled USDC float pays.
    const checkInput = (q: { inAmount: string }) => {
      if (a.asset === "SOL_LEND" && q.inAmount !== quoteArgs.amountRaw.toString()) throw new Error(`Planting refused: the ${a.asset} quote spends ${q.inAmount}, not the ${quoteArgs.amountRaw} asked for (pull less fee)`);
    };
    // 11-27 (Kimi pace scope item 3): the quote and its checks, as one step the stale-quote guard below can take again.
    const takeQuote = async () => {
      let quote = await getQuote(quoteArgs);
      checkQuoteMints(quote, { inputMint: USDC_MINT, outputMint: coin.mint });
      checkInput(quote);
      // Ruling A as corrected (Task 12): on a LEASHED coin leg the swap's minimum is max(route less 100 bps, floor + 1). The route under
      // the floor skips; when 100 bps would land under the floor, re-quote at the tighter slippage (Jupiter's swap enforces the quote's
      // own slippageBps, so a re-quote is the documented way; no instruction bytes are edited). Never looser than 100 bps.
      if (swapFloor !== null) {
        const slip = (out: string) => (a.asset === "SOL_LEND" ? solLendSwapSlippageBps : coinSwapSlippageBps)(BigInt(out), swapFloor);
        let bps = slip(quote.outAmount);
        if (bps === null) throw new Error(`${a.asset}: route under floor (route ${quote.outAmount} < floor ${swapFloor}); the leg skips today`);
        const requote = async (at: number) => {
          quote = await getQuote({ ...quoteArgs, slippageBps: at });
          checkQuoteMints(quote, { inputMint: USDC_MINT, outputMint: coin.mint });
          checkInput(quote);
        };
        if (bps !== SWAP_SLIPPAGE_BPS) {
          await requote(bps);
          // 12-02 (Fix C): the re-quote moved and its minimum fell under the floor, but its own route still clears it: the slippage is
          // taken from the re-quote, and one final quote (bounded: one extra Jupiter call per leg). Still under: the leg skips.
          if (BigInt(quote.otherAmountThreshold) < swapFloor) {
            const again = slip(quote.outAmount);
            if (again !== null && again !== bps) { bps = again; await requote(bps); }
          }
        }
        if (BigInt(quote.otherAmountThreshold) < swapFloor) throw new Error(`${a.asset}: route under floor (minimum ${quote.otherAmountThreshold} < floor ${swapFloor} after re-quote at ${bps} bps); the leg skips today`);
      }
      // Task 15b: the fee wallet is paid on a lending leg ONLY by the pinned transfer: a quote carrying a platform fee, or a route naming
      // the fee wallet's USDC account, is refused (we never ask for either; this catches an answer that adds one).
      if (lendFee) {
        const pf = (quote as { platformFee?: { amount?: string; feeBps?: number } | null }).platformFee;
        if (pf && (Number(pf.feeBps ?? 0) !== 0 || BigInt(pf.amount ?? "0") !== 0n)) throw new Error(`Planting refused: the ${a.asset} quote carries a platform fee (${pf.feeBps ?? "?"} bps); a lending swap never pays one`);
      }
      return quote;
    };
    // 11-27 (Kimi pace scope item 3): the run's Jupiter pace (or a 429 window wait) can hold the swap-instructions call long enough
    // for the quote to go stale. A quote older than QUOTE_MAX_AGE_MS when its instructions come back is taken again, with every check
    // above re-run on the new one, before anything is built from it; after QUOTE_MAX_ROUNDS stale rounds the wallet is "jupiter busy".
    let quote: Awaited<ReturnType<typeof takeQuote>>;
    let swap: Awaited<ReturnType<typeof getSwapInstructions>>;
    for (let round = 1; ; round++) {
      quote = await takeQuote();
      const quotedAt = Date.now();
      swap = await getSwapInstructions({ quote, userPublicKey: puller.address, ...(fee.feeAccount ? { feeAccount: fee.feeAccount } : {}), ...(a.asset === "SKR" ? {} : { destinationTokenAccount: destination }) });
      const age = Date.now() - quotedAt;
      if (age <= QUOTE_MAX_AGE_MS) break;
      if (round >= QUOTE_MAX_ROUNDS) throw new JupiterRateLimited(`Jupiter busy: the quote went stale ${round} times waiting for its instructions (last ${age} ms old)`);
      console.log(`planting ${a.asset} for ${a.delegator}: the quote was ${age} ms old when its instructions came back; quoting again`);
    }
    if (lendFee && [...swap.setup, swap.swap, ...(swap.cleanup ? [swap.cleanup] : [])].some((ix) => (ix.accounts ?? []).some((x) => x.address === lendFee.pin.destination)))
      throw new Error(`Planting refused: the ${a.asset} swap names the fee wallet's USDC account ${lendFee.pin.destination}; a lending leg pays its fee only by the pinned transfer`);
    checkSwapInstructions(swap, { puller: puller.address, ...(fee.feeAccount ? { feeAccount: fee.feeAccount } : {}), wsolAccount: pullerWsol, destination, source: pullerUsdc, ...(coin.held === "wallet" ? { destinationOwner: a.user } : {}) });
    body.push(...swap.setup, swap.swap, ...(swap.cleanup ? [swap.cleanup] : []));
    lookupTables = swap.lookupTables;
    expectedOutRaw = BigInt(quote.outAmount);
    swapMin = BigInt(quote.otherAmountThreshold);
  }

  // 11-28 (Kimi fix 3): the posted price's age now that Jupiter has answered (see PostedPriceAged); buildPlantingTx re-posts.
  if (postedPrice !== null && leg !== null) {
    const maxAgeS = a.priceOpts?.maxAgeS ?? LEG_SPEC[leg].maxAgeS;
    const ageS = Math.floor(Date.now() / 1000) - Number(postedPrice.publishTime);
    if (postedPriceTooOldAfterSwap(ageS, maxAgeS)) throw new PostedPriceAged(`${a.asset}: the posted price was ${ageS} s old when the swap instructions came back (re-posted under ${maxAgeS - FRESH_MARGIN_S - POST_SWAP_HEADROOM_S} s, max age ${maxAgeS} s); the leg skips today`);
  }

  // 5-6. Deposit or stake; what the delivery guard and the leash expect.
  let minOutRaw: bigint;
  let leashMinOutRaw: bigint | null = null;
  let deliveryAccount: Address;
  let pullerJl: Address | null = null;
  let jlLeftover: 0n | 1n | null = null;
  let jlRn: bigint | null = null;
  // Task 15: USDC lending deposits the pull less its fee, plus this user's carry (the float moves by -carry: +pull -fee -deposit).
  const depositRaw = a.asset === "USDC_LEND" ? a.pullRaw - (feeRaw ?? 0n) + carry("USDC") : a.asset === "SOL_LEND" ? swapMin + carry("WSOL") : 0n;
  if (a.venue === "kamino_klend") {
    const asset = a.asset as LendAsset;
    const r = venueRate as { rn: bigint; rd: bigint };
    minOutRaw = klendMinOut(depositRaw, r);
    expectedOutRaw = (depositRaw * r.rd) / r.rn;
    venueIxs(await buildKlendDepositIxs({ puller, user: a.user, asset, amountRaw: depositRaw }));
    deliveryAccount = await ataOf(a.user, KLEND[asset].collateralMint);
    leashMinOutRaw = leg === null ? null : minOutRaw;
  } else if (a.venue === "jupiter_lend") {
    const asset = a.asset as LendAsset;
    const r = venueRate as { rn: bigint; rd: bigint };
    jlRn = r.rn;
    pullerJl = await ataOf(puller.address, JLEND[asset].fTokenMint);
    jlLeftover = a.jlLeftover ?? JL_EXPECTED_LEFTOVER;
    const bal = await rpc().getAccountInfo(pullerJl, { encoding: "base64", commitment: "confirmed" }).send();
    const d = await buildJlendDepositIxs({ puller, user: a.user, asset, depositRaw, rn: r.rn, pullerJlBalance: tokenAmountOf(bal.value ? new Uint8Array(Buffer.from(bal.value.data[0], "base64")) : null), leftover: jlLeftover });
    venueIxs(d.ixs);
    minOutRaw = d.minOutRaw;
    expectedOutRaw = d.minOutRaw;
    watched.push(pullerJl);
    deliveryAccount = await ataOf(a.user, JLEND[asset].fTokenMint);
    leashMinOutRaw = leg === null ? null : minOutRaw;
  } else if (a.asset === "SKR") {
    minOutRaw = swapMin;
    body.push(await buildStakeIx({ payer: puller, user: a.user, amountRaw: minOutRaw + carry("SKR") }));
    deliveryAccount = await skrAta(puller.address);
    if (leg !== null) leashMinOutRaw = (minOutRaw * 1_000_000_000n) / (skrSharePrice ?? (await sharePrice())) - 1n;
  } else {
    minOutRaw = swapMin;
    deliveryAccount = await ataOf(a.user, coin.mint);
    leashMinOutRaw = leg === null ? null : minOutRaw;
  }

  // Carry-in (T5 review): min_out > 0 always. The program refuses a 0 (GUARD:MIN_OUT_ZERO) and a 0 makes every delivery guard vacuous.
  if (minOutRaw <= 0n) throw new Error(`${a.asset}: min_out ${minOutRaw} is not positive; the leg skips today`);
  if (leashMinOutRaw !== null && leashMinOutRaw <= 0n) throw new Error(`${a.asset}: leash min_out ${leashMinOutRaw} is not positive; the leg skips today`);

  // 3 and 7. The pull (leash or today's) and the settle.
  let pull: Instruction;
  let settle: Instruction | null = null;
  let preRaw: bigint | null = null;
  if (leg !== null) {
    const la = await legAccounts({ leg, user: a.user, ...(priceAccount ? { priceAccount } : {}) });
    if ((leashMinOutRaw as bigint) < (floor as bigint)) throw new Error(`${a.asset}: min_out ${leashMinOutRaw} is under the leash floor ${floor}; the leg skips today`);
    preRaw = await readReceipt({ leg, receipt: la.receipt });
    pull = await buildPullIx({ puller, delegator: a.delegator, user: a.user, leg, amountRaw: a.pullRaw, minOutRaw: leashMinOutRaw as bigint, delegationPda: a.delegationPda, legAccounts: la });
    settle = await buildSettleIx({ user: a.user, leg, preRaw, minOutRaw: leashMinOutRaw as bigint, amountRaw: a.pullRaw, legAccounts: la });
  } else {
    pull = await buildTransferRecurringIx({ delegator: a.delegator, delegatee: puller, delegationPda: a.delegationPda, amountRaw: a.pullRaw });
  }

  const ixs: Instruction[] = [
    getSetComputeUnitLimitInstruction({ units: PLANTING_CU_LIMIT }), getSetComputeUnitPriceInstruction({ microLamports: 1_000n }),
    ...atas, ...(postIx ? [postIx] : []), pull, ...(lendFee?.transfer ? [lendFee.transfer] : []), ...body, ...(settle ? [settle] : []),
  ];
  // T7 carry: the whole transaction against an allowlist (every program, every ATA create, every Token instruction), then each part's own checker.
  checkPlantingInstructions(ixs, { puller: puller.address, user: a.user, asset: a.asset, venue: a.venue, leashed: leg !== null, pullerWsol, pullerJl,
    userMints: lend ? [LEG_RECEIPT_MINT(a.asset as LendAsset, a.venue as AutoVenue)] : coin.held === "wallet" ? [coin.mint] : [], posted: postIx !== null, fee: lendFee?.pin ?? null });
  if (leg !== null) checkLeashInstructions(ixs, { user: a.user, leg, amountRaw: a.pullRaw, minOutRaw: leashMinOutRaw as bigint });
  // Carry-in (T6 review): the K-Lend deposit amount is BOUND to this leg's own amount (the pull, plus this user's own carry). The
  // puller's USDC / WSOL account is pooled across users, so a larger deposit would draw other users' float into this user's receipt.
  if (a.venue === "kamino_klend") await checkKlendDepositInstructions(ixs, { puller: puller.address, user: a.user, asset: a.asset as LendAsset, amountRaw: depositRaw });
  if (a.venue === "jupiter_lend") await checkJlendDepositInstructions(ixs, { puller: puller.address, user: a.user, asset: a.asset as LendAsset, depositRaw, rn: jlRn as bigint });

  // `measureAlt` (Task 12, the go-live gate's --assume-alt, MEASUREMENT ONLY): compress with these addresses as an in-memory Sprouts
  // ALT at a placeholder table address instead of SPROUTS_ALT, to size a planting before the owner creates the ALT. The result
  // references a table that is not on chain: it can be neither sent nor simulated. The run never passes it.
  const alt = a.measureAlt ? undefined : process.env.SPROUTS_ALT;
  const tableAddrs = [...lookupTables, ...(alt ? [address(alt)] : [])];
  const tables = await fetchAddressesForLookupTables(tableAddrs, rpc());
  if (a.measureAlt) { tables[MEASURE_ALT] = a.measureAlt; tableAddrs.push(MEASURE_ALT); }
  const { value: { blockhash, lastValidBlockHeight } } = await rpc().getLatestBlockhash().send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(puller, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
    (m) => compressTransactionMessageUsingAddressLookupTables(m, tables),
  );
  const tx = await signTransactionMessageWithSigners(message);
  const sizeBytes = getTransactionEncoder().encode(tx).length;
  if (sizeBytes > MAX_TX_BYTES) throw new Error(`${a.asset} planting is ${sizeBytes} bytes, over ${MAX_TX_BYTES}`);
  return {
    tx, signature: getSignatureFromTransaction(tx), expectedOutRaw, minOutRaw, lookupTables: tableAddrs, lastValidBlockHeight, deliveryAccount, watched, usdcFloat: pullerUsdc, wsolFloat: pullerWsol, skrFloat: a.asset === "SKR" ? null : pullerSkr,
    asset: a.asset, venue: a.venue, leg, preRaw, leashMinOutRaw, leashFloorRaw: floor, pullerJl, jlLeftover, cleanup, carryIn: a.carryIn, sizeBytes, priceTxBytes, postedPrice,
    ...(feeRaw !== null ? { feeRaw } : {}),
  };
}

const LEG_RECEIPT_MINT = (asset: LendAsset, venue: AutoVenue): Address => (venue === "kamino_klend" ? KLEND[asset].collateralMint : JLEND[asset].fTokenMint);
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const TOKEN_PROGRAMS = new Set<string>([TOKEN_PROGRAM_ADDRESS, "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
const SYNC_NATIVE = 17;

/**
 * Task 7 carry, contracts 3.3: the whole transaction against an allowlist, on top of each part's own checker (Jupiter's response,
 * the venue's deposit, the leash pair). Every top-level program must be one this leg uses, each the expected number of times.
 * Every ATA instruction is a create paid by the puller, for the puller's own account or for THIS user's account of this leg's coin
 * or receipt mint. Every Token instruction is either on the puller's jl account (checkJlendDepositInstructions rules on each one)
 * or Jupiter's SyncNative on the puller's WSOL account; a Transfer, Approve, SetAuthority, Burn or Close on any other account
 * (another user's, the puller's USDC float), and any CloseAccount of the pooled WSOL account (review I1), is refused.
 *
 * Task 15, `fee` (a lend leg with a fee; null on every other leg, where any Token transfer stays refused as before): exactly one
 * Token-program (never Token-2022) Transfer [source, destination, authority] or TransferChecked [source, USDC, destination,
 * authority] with 6 decimals, from fee.source to fee.destination, signed by the puller, of exactly fee.amountRaw; none when the
 * amount is 0. A second one is refused, and so is a missing one. The fee wallet (fee.owner) may get an account created only for
 * USDC at fee.destination, and only when a fee is due (amount > 0; review): a 0 fee carries neither the transfer nor the create.
 */
export function checkPlantingInstructions(ixs: readonly Instruction[], a: { puller: Address; user: Address; asset: LiveAsset; venue: AutoVenue | null; leashed: boolean; pullerWsol: Address; pullerJl: Address | null; userMints: Address[]; posted: boolean; fee: LendFeePin | null }): void {
  const refuse = (why: string): never => { throw new Error(`Planting refused: ${why}`); };
  // Each program this leg may call at the top level, and how many times (a range).
  const expected = new Map<string, [number, number]>([
    [a.leashed ? LEASH_PROGRAM : SUBSCRIPTIONS_PROGRAM, a.leashed ? [2, 2] : [1, 1]],
    ...(a.asset !== "USDC_LEND" ? [[JUPITER_AGGREGATOR, [1, 1]] as [string, [number, number]]] : []),
    ...(a.venue === "kamino_klend" ? [[KLEND_PROGRAM, [2, 2]] as [string, [number, number]]] : []),
    ...(a.venue === "jupiter_lend" ? [[JLEND_PROGRAM, [1, 1]] as [string, [number, number]]] : []),
    ...(a.asset === "SKR" ? [[SKR_STAKING_PROGRAM, [1, 1]] as [string, [number, number]]] : []),
    ...(a.posted ? [[PYTH_RECEIVER, [1, 1]] as [string, [number, number]]] : []),
  ]);
  const seen = new Map<string, number>();
  let feeTransfers = 0;
  for (const ix of ixs) {
    const prog = ix.programAddress as string;
    const data = ix.data ?? new Uint8Array();
    const acc = (i: number) => ix.accounts?.[i]?.address as string | undefined;
    if (prog === COMPUTE_BUDGET) continue;
    if (prog === ASSOCIATED_TOKEN_PROGRAM_ADDRESS) {
      if (!(data.length === 0 || (data.length === 1 && (data[0] === 0 || data[0] === 1)))) refuse(`associated-token instruction ${data[0]} is not a create`);
      if (acc(0) !== a.puller) refuse(`an account creation paid by ${acc(0)}, not the puller`);
      const owner = acc(2);
      if (owner === a.puller) continue;
      if (a.fee && a.fee.amountRaw > 0n && owner === a.fee.owner) {
        if (acc(3) !== USDC_MINT || acc(1) !== a.fee.destination) refuse(`an account creation for the fee wallet's ${acc(3)} at ${acc(1)}, not its USDC account`);
        continue;
      }
      if (owner !== a.user) refuse(`an account creation for ${owner}, who is neither the puller nor this user`);
      if (!a.userMints.includes(acc(3) as Address)) refuse(`an account creation for this user's ${acc(3)}, not this leg's coin or receipt`);
      continue;
    }
    if (TOKEN_PROGRAMS.has(prog)) {
      const target = acc(0);
      if (a.pullerJl && target === a.pullerJl) continue;
      if (data.length === 1 && data[0] === SYNC_NATIVE && target === a.pullerWsol) continue;
      if (a.fee && a.fee.amountRaw > 0n && isFeeTransfer(ix, a.fee, a.puller)) {
        if (++feeTransfers > 1) refuse(`a second fee transfer to ${a.fee.destination}`);
        continue;
      }
      refuse(`Token instruction ${data[0]} on ${target} is not allowed in a planting`);
    }
    if (!expected.has(prog)) refuse(`program ${prog} is not allowed in a ${a.asset} planting`);
    seen.set(prog, (seen.get(prog) ?? 0) + 1);
  }
  for (const [prog, [lo, hi]] of expected) {
    const n = seen.get(prog) ?? 0;
    if (n < lo || n > hi) refuse(`${n} instructions of ${prog}, expected ${lo === hi ? lo : `${lo}-${hi}`}`);
  }
  if (a.fee && a.fee.amountRaw > 0n && feeTransfers === 0) refuse(`the fee transfer is missing (${a.fee.amountRaw} to ${a.fee.destination})`);
}

const TRANSFER = 3;
const TRANSFER_CHECKED = 12;
/** Task 15: the exact fee transfer (Token program only): Transfer or TransferChecked (USDC, 6 decimals), pinned source, destination, authority and amount, no extra accounts. */
function isFeeTransfer(ix: Instruction, fee: LendFeePin, puller: Address): boolean {
  if (ix.programAddress !== TOKEN_PROGRAM_ADDRESS) return false;
  const data = ix.data ?? new Uint8Array();
  const accs = (ix.accounts ?? []).map((x) => x.address as string);
  let source: string, destination: string, authority: string;
  if (data[0] === TRANSFER && data.length === 9 && accs.length === 3) [source, destination, authority] = accs;
  else if (data[0] === TRANSFER_CHECKED && data.length === 10 && data[9] === 6 && accs.length === 4 && accs[1] === USDC_MINT) [source, , destination, authority] = accs;
  else return false;
  return source === fee.source && destination === fee.destination && authority === puller && Buffer.from(data).readBigUInt64LE(1) === fee.amountRaw;
}

/** Mainnet simulation, no side effects; reads the delivery account and every watched account before, and as the simulation leaves them. */
export async function simulatePlanting(b: BuiltPlanting): Promise<Simulation> {
  const addrs = [b.deliveryAccount, ...b.watched];
  const before = await rpc().getMultipleAccounts(addrs, { encoding: "base64", commitment: "confirmed" }).send();
  // Task 12 (measured on mainnet 10-04): an account the transaction closes comes back from simulateTransaction as lamports 0,
  // System-owned, 0 data bytes, not null; it reads as absent (null). Review M1: that holds ONLY for the puller's jl account (the one
  // account a planting closes) and only with lamports 0; any other 0-byte or short buffer still throws (never read as "absent",
  // which would pass a float guard).
  const amount = (v: { data: [string, string]; lamports?: bigint | number } | null | undefined, at: Address) => {
    if (!v) return null;
    const bytes = new Uint8Array(Buffer.from(v.data[0], "base64"));
    if (bytes.length === 0 && b.pullerJl !== null && at === b.pullerJl && BigInt(v.lamports ?? -1) === 0n) return null;
    return tokenAmountOf(bytes);
  };
  const pre = before.value.map((v, i) => amount(v as never, addrs[i]));
  const res = await rpc().simulateTransaction(getBase64EncodedWireTransaction(b.tx), {
    encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: addrs },
  }).send();
  const after = res.value.accounts ?? [];
  const ok = !res.value.err;
  const out: Simulation = { ok, err: res.value.err, logs: [...(res.value.logs ?? [])], units: Number(res.value.unitsConsumed ?? 0) };
  if (ok) {
    out.delivery = { pre: pre[0] ?? 0n, post: amount(after[0] as never, addrs[0]) ?? 0n };
    out.watched = Object.fromEntries(b.watched.map((w, i) => [w, { pre: pre[i + 1], post: amount(after[i + 1] as never, addrs[i + 1]) }]));
  }
  return out;
}

type TokenBalance = { mint: string; owner?: string; uiTokenAmount: { amount: string } };

/**
 * What one confirmed transaction changed in `owner`'s SKR holdings, from its own pre and post token balances (R207 #2). Read by
 * signature, so other users' plantings landing at the same time in the same puller account cannot leak into it. Throws when the
 * owner has no SKR account in the transaction at all: an SKR planting always touches it (the swap fills it, the stake drains it).
 */
export function skrChangeFromMeta(meta: { preTokenBalances?: readonly TokenBalance[] | null; postTokenBalances?: readonly TokenBalance[] | null }, owner: string): bigint {
  const mine = (list: readonly TokenBalance[] | null | undefined) => (list ?? []).filter((b) => b.mint === SKR_MINT && b.owner === owner);
  const pre = mine(meta.preTokenBalances);
  const post = mine(meta.postTokenBalances);
  if (!pre.length && !post.length) throw new Error(`no SKR account of ${owner} in the transaction`);
  const sum = (l: TokenBalance[]) => l.reduce((s, b) => s + BigInt(b.uiTokenAmount.amount), 0n);
  return sum(post) - sum(pre);
}

/** The puller's SKR change in a confirmed planting: what the swap delivered minus what the stake took (R207 #2). */
export async function pullerSkrChangeRaw(signature: string): Promise<bigint> {
  const puller = await pullerSigner();
  const tx = await rpc().getTransaction(signature as Parameters<ReturnType<typeof rpc>["getTransaction"]>[0], { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send();
  if (!tx?.meta) throw new Error(`transaction ${signature} not found`);
  return skrChangeFromMeta(tx.meta as Parameters<typeof skrChangeFromMeta>[0], puller.address);
}

/** The puller's change of one mint inside one confirmed transaction, from that transaction's own balances (skrChangeFromMeta generalised). */
// PREFLIGHT 10-04 s20 (Kimi F6, refuted): `TokenBalance` is the module-local type already in planting.ts (beside skrChangeFromMeta).
// Do NOT import a `TokenBalance` from @solana/kit: it would be a duplicate identifier.
export async function pullerTokenChangeRaw(signature: string, mint: Address): Promise<bigint> {
  const puller = await pullerSigner();
  const tx = await rpc().getTransaction(signature as Parameters<ReturnType<typeof rpc>["getTransaction"]>[0], { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send();
  if (!tx?.meta) throw new Error(`transaction ${signature} not found`);
  const meta = tx.meta as { preTokenBalances?: readonly TokenBalance[] | null; postTokenBalances?: readonly TokenBalance[] | null };
  const mine = (list: readonly TokenBalance[] | null | undefined) => (list ?? []).filter((b) => b.mint === mint && b.owner === puller.address);
  const sum = (l: TokenBalance[]) => l.reduce((s, b) => s + BigInt(b.uiTokenAmount.amount), 0n);
  return sum(mine(meta.postTokenBalances)) - sum(mine(meta.preTokenBalances));
}

/** After the planting: reclaim the posted price's rent (puller only, no funds). Throws on a failed send: the run logs it (tidy). */
export async function cleanupPlanting(b: BuiltPlanting): Promise<void> {
  if (!b.cleanup.length) return;
  await sendPullerTx(b.cleanup);
}

/** One puller-signed tx holding `ixs`, sent and confirmed. */
async function sendPullerTx(ixs: Instruction[]): Promise<void> {
  const puller = await pullerSigner();
  const { value: { blockhash, lastValidBlockHeight } } = await rpc().getLatestBlockhash().send();
  const tx = await signTransactionMessageWithSigners(pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayerSigner(puller, m), (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight }, m), (m) => appendTransactionMessageInstructions(ixs, m)));
  await sendPriceTxs([tx]);
}
/** Best effort (a reclaim or a rescue on a path that is already failing): a failure is logged, never thrown over the real reason. */
async function sendPullerIxs(ixs: Instruction[], what: string): Promise<void> {
  try {
    await sendPullerTx(ixs);
  } catch (e) {
    console.error(`${what} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** An SPL token account's amount (u64 little-endian at byte 64); no account is zero. */
export function tokenAmountOf(data: Uint8Array | null): bigint {
  if (!data) return 0n;
  if (data.length < 72) throw new Error(`not a token account (${data.length} bytes)`);
  return Buffer.from(data).readBigUInt64LE(64);
}

/** Send and wait for confirmation (11-24: by HTTP polling, lib/confirm.ts). May throw after the transaction landed: the caller asks the chain. */
export async function sendPlanting(b: BuiltPlanting): Promise<void> {
  const tx = b.tx;
  assertIsTransactionWithBlockhashLifetime(tx);
  await sendAndConfirmByPolling(tx);
}

/** What the chain says about a signature: landed, landed and failed, or not seen (still in flight or never sent). */
export async function signatureStatus(sig: string): Promise<"confirmed" | "failed" | "pending"> {
  return (await signatureStatuses([sig]))[0];
}

/** signatureStatus for several signatures in ONE RPC call (the method takes up to 256), in the order given. */
export async function signatureStatuses(sigs: string[]): Promise<("confirmed" | "failed" | "pending")[]> {
  if (sigs.length === 0) return [];
  const { value } = await rpc().getSignatureStatuses(sigs as unknown as Parameters<ReturnType<typeof rpc>["getSignatureStatuses"]>[0], { searchTransactionHistory: true }).send();
  return sigs.map((_, i) => {
    const s = value[i];
    if (!s) return "pending";
    if (s.err) return "failed";
    return s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? "confirmed" : "pending";
  });
}
