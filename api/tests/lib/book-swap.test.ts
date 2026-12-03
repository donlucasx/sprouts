import { describe, it, expect } from "vitest";
import { extractSwapLegs, bookSwap, type HeliusEnhancedTx, type BookResult } from "@/lib/book-swap";
import { MemoryRepo } from "@/db/memory";
import fixtureJson from "../fixtures/helius-swap.json";
import orderEngineJson from "../fixtures/helius-order-engine-swap.json";

const fixture = fixtureJson as unknown as HeliusEnhancedTx;
const roundup = (r: BookResult) => (r.booked ? r.roundupCents : -1);
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const prices = async (m: string) => (m === "So11111111111111111111111111111111111111112" ? 150 : null);
const clone = (): HeliusEnhancedTx => JSON.parse(JSON.stringify(fixture));

async function repoWithWallet() {
  const r = new MemoryRepo();
  await r.upsertUser({ seedVaultPubkey: "U", sgtMint: "M", skrName: null });
  await r.addWallet({ pubkey: "WALLET", userPubkey: "U", delegationPda: "D", dailyCapCents: 500 });
  return r;
}

describe("extractSwapLegs", () => {
  it("reads the wallet's in and out legs", () => {
    expect(extractSwapLegs(fixture, "WALLET")).toEqual({ wallet: "WALLET", inMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", inAmount: 1.17, outMint: BONK, outAmount: 52000.5 });
  });

  // The real Helius swap event nests token amounts as rawTokenAmount; this is the 09-29 Phantom dust swap (36vBH26K…),
  // which failed to book with out_amount null because the flat tokenAmount the fixture assumed does not exist.
  it("reads rawTokenAmount from a real Helius swap event (SOL in, USDC out)", () => {
    const tx: HeliusEnhancedTx = {
      signature: "36vBH26K", timestamp: 1790630280, type: "SWAP", feePayer: "WALLET", tokenTransfers: [],
      events: { swap: {
        nativeInput: { account: "WALLET", amount: "20000000" }, nativeOutput: null, tokenInputs: [],
        tokenOutputs: [{ userAccount: "WALLET", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", rawTokenAmount: { tokenAmount: "2380122", decimals: 6 } }],
      } },
    };
    expect(extractSwapLegs(tx, "WALLET")).toEqual({
      wallet: "WALLET", inMint: "So11111111111111111111111111111111111111112", inAmount: 0.02,
      outMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", outAmount: 2.380122,
    });
  });

  it("returns null for a wallet not in the transfers", () => {
    expect(extractSwapLegs(fixture, "SOMEONE")).toBeNull();
  });
});

describe("bookSwap", () => {
  // Review M14: when the Seed Vault key is also the trading wallet, a stORE planting moves USDC out of it and stORE into it,
  // so the fallback scan would book Sprouts' own planting as a swap; anything the puller paid for is skipped.
  it("never books a transaction the puller paid for", async () => {
    const repo = await repoWithWallet();
    const tx = clone();
    tx.feePayer = "PULLER";
    const r = await bookSwap({ repo, tx, priceUsd: prices, ignoreFeePayer: "PULLER" });
    expect(r.booked).toBe(false);
    expect((await repo.unplantedSwaps("WALLET")).length).toBe(0);
  });

  it("books a $1.17 memecoin swap as an 83-cent round-up", async () => {
    const repo = await repoWithWallet();
    expect(await bookSwap({ repo, tx: fixture, priceUsd: prices })).toEqual({ booked: true, walletPubkey: "WALLET", roundupCents: 83 });
    const s = (await repo.unplantedSwaps("WALLET"))[0];
    expect(s.class).toBe("memecoin");
    expect(s.usdSizeCents).toBe(117);
  });

  it("ignores an unknown wallet", async () => {
    expect(await bookSwap({ repo: new MemoryRepo(), tx: fixture, priceUsd: prices })).toEqual({ booked: false });
  });

  it("is idempotent on the signature", async () => {
    const repo = await repoWithWallet();
    await bookSwap({ repo, tx: fixture, priceUsd: prices });
    expect((await bookSwap({ repo, tx: fixture, priceUsd: prices })).booked).toBe(false);
  });

  it("an unpriced swap is NOT booked", async () => {
    const repo = await repoWithWallet();
    const tx = clone();
    tx.signature = "sig-unpriced";
    tx.tokenTransfers[0].mint = "Unknown1";
    tx.events!.swap!.tokenInputs![0].mint = "Unknown1";
    expect(await bookSwap({ repo, tx, priceUsd: prices })).toEqual({ booked: false, unpriced: true, walletPubkey: "WALLET" });
    expect(await repo.unplantedSwaps("WALLET")).toEqual([]);
  });

  it("a two-hop swap (four transfers) still reads the wallet's own legs", async () => {
    const repo = await repoWithWallet();
    const tx = clone();
    tx.signature = "sig-2hop";
    delete tx.events;
    tx.tokenTransfers = [
      tx.tokenTransfers[0],
      { fromUserAccount: "POOL", toUserAccount: "POOL2", mint: "MID", tokenAmount: 9 },
      { fromUserAccount: "POOL2", toUserAccount: "POOL", mint: "MID2", tokenAmount: 9 },
      tx.tokenTransfers[1],
    ];
    expect(roundup(await bookSwap({ repo, tx, priceUsd: prices }))).toBe(83);
  });

  it("a native SOL leg is read from events.swap", async () => {
    const repo = await repoWithWallet();
    const tx = clone();
    tx.signature = "sig-sol";
    tx.tokenTransfers = [tx.tokenTransfers[1]];
    tx.events = { swap: { nativeInput: { account: "WALLET", amount: "10000000" }, tokenOutputs: [{ userAccount: "WALLET", mint: BONK, rawTokenAmount: { tokenAmount: "5200050000", decimals: 5 } }] } };
    expect(roundup(await bookSwap({ repo, tx, priceUsd: prices }))).toBe(50);
  });

  it("uses the user's rules (round-up off)", async () => {
    const repo = await repoWithWallet();
    await repo.saveRules("U", { roundupOn: false });
    expect(roundup(await bookSwap({ repo, tx: fixture, priceUsd: prices }))).toBe(0);
  });

  it("ignores a revoked wallet and a one-sided transfer; Helius's label alone decides nothing (09-30)", async () => {
    const repo = await repoWithWallet();
    await repo.setWalletStatus("WALLET", "revoked");
    expect((await bookSwap({ repo, tx: fixture, priceUsd: prices })).booked).toBe(false);
    const repo2 = await repoWithWallet();
    const sent: HeliusEnhancedTx = { signature: "sent", timestamp: fixture.timestamp, type: "TRANSFER", feePayer: "WALLET",
      tokenTransfers: [{ fromUserAccount: "WALLET", toUserAccount: "FRIEND", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", tokenAmount: 5 }] };
    expect((await bookSwap({ repo: repo2, tx: sent, priceUsd: prices })).booked).toBe(false);
    const relabelled = clone();
    relabelled.type = "TRANSFER"; // the same swap under another label still has two legs
    expect((await bookSwap({ repo: repo2, tx: relabelled, priceUsd: prices })).booked).toBe(true);
  });
});

// 09-30: Phantom routed two swaps through Jupiter's Order Engine (61DFfe…). Helius parses them as INITIALIZE_ACCOUNT with the
// transfers listed plainly and no swap event, so nothing booked and the round-ups were lost. The fixture is the real 10:44 swap:
// 0.1 SOL out as a native transfer, 11.899598 USDC in as a token transfer.
describe("a swap Helius did not label SWAP", () => {
  const WSOL = "So11111111111111111111111111111111111111112";
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const PHANTOM = "887dEPR85vfSZ45zFrxttJ6cLomwvnYbh5HnyGbTAXVu";
  const orderEngine = orderEngineJson as unknown as HeliusEnhancedTx;
  const priced = async (m: string) => (m === WSOL ? 119 : m === USDC ? 1 : null);
  async function repoWithPhantom() {
    const r = new MemoryRepo();
    await r.upsertUser({ seedVaultPubkey: "U", sgtMint: "M", skrName: null });
    await r.addWallet({ pubkey: PHANTOM, userPubkey: "U", delegationPda: "D", dailyCapCents: 500 });
    return r;
  }

  it("reads the wallet's legs from its native and token transfers when there is no swap event", () => {
    expect(extractSwapLegs(orderEngine, PHANTOM)).toEqual({ wallet: PHANTOM, inMint: WSOL, inAmount: 0.1, outMint: USDC, outAmount: 11.899598 });
  });

  it("books it: $11.90 of SOL into USDC rounds up 10 cents", async () => {
    const repo = await repoWithPhantom();
    const r = await bookSwap({ repo, tx: orderEngine, priceUsd: priced });
    expect(roundup(r)).toBe(10);
    const [row] = await repo.unplantedSwaps(PHANTOM);
    expect(row.usdSizeCents).toBe(1190);
    expect([row.inMint, row.outMint]).toEqual([WSOL, USDC]);
  });

  it("never books a plain transfer: one side only is not a swap", async () => {
    const repo = await repoWithPhantom();
    const sent: HeliusEnhancedTx = { signature: "t1", timestamp: 1790800000, type: "TRANSFER", feePayer: PHANTOM, tokenTransfers: [],
      nativeTransfers: [{ fromUserAccount: PHANTOM, toUserAccount: "FRIEND", amount: 50_000_000 }] };
    const received: HeliusEnhancedTx = { signature: "t2", timestamp: 1790800000, type: "TRANSFER", feePayer: "FRIEND",
      tokenTransfers: [{ fromUserAccount: "FRIEND", toUserAccount: PHANTOM, mint: USDC, tokenAmount: 5 }] };
    const wrap: HeliusEnhancedTx = { signature: "t3", timestamp: 1790800000, type: "UNKNOWN", feePayer: PHANTOM,
      tokenTransfers: [{ fromUserAccount: "", toUserAccount: PHANTOM, mint: WSOL, tokenAmount: 0.1 }],
      nativeTransfers: [{ fromUserAccount: PHANTOM, toUserAccount: "", amount: 100_000_000 }] };
    for (const tx of [sent, received, wrap]) expect((await bookSwap({ repo, tx, priceUsd: priced })).booked).toBe(false);
    expect((await repo.unplantedSwaps(PHANTOM)).length).toBe(0);
  });
});

// 11-01 (sweep): allimanncedric's Titan sell of 94 GKHg on 10-30 (4sBPdcyx…), as Helius parsed it: the token leaves the wallet,
// the SOL comes back only as the wallet's balance change (Titan unwrapped it in its own account). It was never booked.
describe("a Titan sell paid in SOL with no transfer to the wallet", () => {
  const WSOL = "So11111111111111111111111111111111111111112";
  const GKHG = "GKHgMEMEmintxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
  const titan = (over: Partial<HeliusEnhancedTx> = {}): HeliusEnhancedTx => ({
    signature: "4sBPdcyxF8kdp9FmzMD9sZSfLztavu2EZJppDHLjxm6LpStzXKFdek5j4cN1JTD6taKvSFVBkLFCFtrycd5enNfg",
    timestamp: 1793362272, type: "SWAP", feePayer: "WALLET", fee: 5001,
    tokenTransfers: [
      { fromUserAccount: "D5Yq", toUserAccount: "HHLt", mint: GKHG, tokenAmount: 93.9039852 },
      { fromUserAccount: "HHLt", toUserAccount: "D5Yq", mint: WSOL, tokenAmount: 0.000139484 },
      { fromUserAccount: "D5Yq", toUserAccount: "3Xfi", mint: GKHG, tokenAmount: 0.0960148 },
      { fromUserAccount: "3Xfi", toUserAccount: "D5Yq", mint: WSOL, tokenAmount: 1.45e-7 },
      { fromUserAccount: "WALLET", toUserAccount: "D5Yq", mint: GKHG, tokenAmount: 94 },
      { fromUserAccount: "D5Yq", toUserAccount: "2rbM", mint: WSOL, tokenAmount: 0.00000113 },
    ],
    nativeTransfers: [],
    accountData: [{ account: "WALLET", nativeBalanceChange: 133498 }, { account: "D5Yq", nativeBalanceChange: 0 }],
    ...over,
  });

  it("reads the SOL received from the wallet's balance change, the fee added back", () => {
    expect(extractSwapLegs(titan(), "WALLET")).toEqual({ wallet: "WALLET", inMint: GKHG, inAmount: 94, outMint: WSOL, outAmount: 0.000138499 });
  });

  it("books it", async () => {
    const repo = await repoWithWallet();
    const r = await bookSwap({ repo, tx: titan(), priceUsd: prices });
    expect(r.booked).toBe(true);
    const [row] = [...repo.swaps.values()].filter((s) => s.walletPubkey === "WALLET").sort((a, b) => a.ts.getTime() - b.ts.getTime());
    expect([row.inMint, row.outMint]).toEqual([GKHG, WSOL]);
  });

  it("only for a transaction Helius labels SWAP: a token send that refunds account rent is not a sale", () => {
    expect(extractSwapLegs(titan({ type: "TRANSFER" }), "WALLET")).toBeNull();
    expect(extractSwapLegs(titan({ type: "UNKNOWN" }), "WALLET")).toBeNull();
  });

  it("no SOL gained (or no balance data): still one-sided, not booked", () => {
    expect(extractSwapLegs(titan({ accountData: [{ account: "WALLET", nativeBalanceChange: -5001 }] }), "WALLET")).toBeNull();
    expect(extractSwapLegs(titan({ accountData: undefined }), "WALLET")).toBeNull();
  });

  it("the fee is added back only when this wallet paid it", () => {
    expect(extractSwapLegs(titan({ feePayer: "RELAYER" }), "WALLET")!.outAmount).toBe(0.000133498);
  });
});

// 10-06 (2xYqKn37…, the Seeker's Seed Vault wallet): the wallet app took its fee in the swap, so USDC left the wallet in TWO
// transfers, 0.01215 (the fee, first) and 1.48785 (the swap). Reading only the first booked a $1.50 swap as 1 cent (99-cent
// round-up). A leg is every transfer of that coin out of (or into) the wallet, added up.
describe("a swap whose wallet app takes a fee in the same coin", () => {
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const WSOL_MINT = "So11111111111111111111111111111111111111112";
  const SEED = "SEEDVAULT";

  it("adds up every USDC transfer out of the wallet (no swap event)", () => {
    const tx: HeliusEnhancedTx = {
      signature: "2xYqKn37", timestamp: 1791323206, type: "UNKNOWN", feePayer: SEED,
      tokenTransfers: [
        { fromUserAccount: SEED, toUserAccount: "FEE", mint: USDC, tokenAmount: 0.01215 },
        { fromUserAccount: SEED, toUserAccount: "POOL", mint: USDC, tokenAmount: 1.48785 },
      ],
      nativeTransfers: [{ fromUserAccount: "POOL", toUserAccount: SEED, amount: 12_277_022 }],
    };
    const legs = extractSwapLegs(tx, SEED)!;
    expect(legs.inMint).toBe(USDC);
    expect(legs.inAmount).toBeCloseTo(1.5, 9);
    expect(legs.outMint).toBe(WSOL_MINT);
    expect(legs.outAmount).toBeCloseTo(0.012277022, 9);
  });

  it("adds up every token input of the wallet in the swap event", () => {
    const leg = (amount: string) => ({ userAccount: SEED, mint: USDC, rawTokenAmount: { tokenAmount: amount, decimals: 6 } });
    const tx: HeliusEnhancedTx = {
      signature: "2xYqKn37", timestamp: 1791323206, type: "SWAP", feePayer: SEED, tokenTransfers: [],
      events: { swap: { nativeInput: null, nativeOutput: { account: SEED, amount: "12277022" }, tokenInputs: [leg("12150"), leg("1487850")], tokenOutputs: [] } },
    };
    const legs = extractSwapLegs(tx, SEED)!;
    expect(legs.inMint).toBe(USDC);
    expect(legs.inAmount).toBeCloseTo(1.5, 9);
  });

  it("books it as a $1.50 swap: a 50-cent round-up, not 99", async () => {
    const repo = new MemoryRepo();
    await repo.upsertUser({ seedVaultPubkey: "U", sgtMint: "M", skrName: null });
    await repo.addWallet({ pubkey: SEED, userPubkey: "U", delegationPda: "D", dailyCapCents: 500 });
    const tx: HeliusEnhancedTx = {
      signature: "2xYqKn37", timestamp: 1791323206, type: "UNKNOWN", feePayer: SEED,
      tokenTransfers: [
        { fromUserAccount: SEED, toUserAccount: "FEE", mint: USDC, tokenAmount: 0.01215 },
        { fromUserAccount: SEED, toUserAccount: "POOL", mint: USDC, tokenAmount: 1.48785 },
      ],
      nativeTransfers: [{ fromUserAccount: "POOL", toUserAccount: SEED, amount: 12_277_022 }],
    };
    expect(roundup(await bookSwap({ repo, tx, priceUsd: prices }))).toBe(50);
  });
});

// 10-27 (his ruling: a top-up is not a swap): a Sprouts top-up is a SOL->USDC swap the linked wallet signs, so without its mark it
// books like any other. The fixture is that shape (0.1 SOL out, USDC in), marked as /api/topup/confirm marks it before the send.
describe("a Sprouts top-up is never booked", () => {
  const PHANTOM = "887dEPR85vfSZ45zFrxttJ6cLomwvnYbh5HnyGbTAXVu";
  const orderEngine = orderEngineJson as unknown as HeliusEnhancedTx;
  async function repoWithPhantom() {
    const r = new MemoryRepo();
    await r.upsertUser({ seedVaultPubkey: "U", sgtMint: "M", skrName: null });
    await r.addWallet({ pubkey: PHANTOM, userPubkey: "U", delegationPda: "D", dailyCapCents: 500 });
    return r;
  }
  const mark = (repo: MemoryRepo, kind: "topup_sent" | "topped_up") =>
    repo.addEvent({ userPubkey: PHANTOM, walletPubkey: PHANTOM, kind, detail: { signature: orderEngine.signature, usdcRaw: "5000000" } });

  it("skips a marked signature quietly, before the on-chain verify is asked", async () => {
    const repo = await repoWithPhantom();
    await mark(repo, "topup_sent");
    let verified = 0;
    const r = await bookSwap({ repo, tx: orderEngine, priceUsd: async () => 1, verify: async () => { verified++; return null; } });
    expect(r).toEqual({ booked: false });
    expect(verified).toBe(0);
    expect(await repo.unplantedSwaps(PHANTOM)).toEqual([]);
  });

  it("still books the same swap when it carries no top-up mark (a SOL->USDC swap made in another app rounds up)", async () => {
    const repo = await repoWithPhantom();
    await repo.addEvent({ userPubkey: PHANTOM, walletPubkey: PHANTOM, kind: "topup_sent", detail: { signature: "another-signature", usdcRaw: "5000000" } });
    expect((await bookSwap({ repo, tx: orderEngine, priceUsd: async () => 1 })).booked).toBe(true);
  });
});

describe("a top-up mark is trusted only for its own wallet (10-27 security review)", () => {
  const PHANTOM = "887dEPR85vfSZ45zFrxttJ6cLomwvnYbh5HnyGbTAXVu";
  const orderEngine = orderEngineJson as unknown as HeliusEnhancedTx;
  it("another user's mark carrying this wallet's swap signature does not stop the booking", async () => {
    const repo = new MemoryRepo();
    await repo.upsertUser({ seedVaultPubkey: "U", sgtMint: "M", skrName: null });
    await repo.addWallet({ pubkey: PHANTOM, userPubkey: "U", delegationPda: "D", dailyCapCents: 500 });
    await repo.addEvent({ userPubkey: "ATTACKER", walletPubkey: "ATTACKER", kind: "topup_sent", detail: { signature: orderEngine.signature, usdcRaw: "5000000" } });
    expect((await bookSwap({ repo, tx: orderEngine, priceUsd: async () => 1 })).booked).toBe(true);
  });
});

// 11-12 (a $1 buy of a tokenized share, 3KGhya4G): the route wraps the wallet's SOL for a hop and sends it straight back, and
// those wSOL transfers are listed BEFORE the real USDC leg. Shape copied from the chain; addresses replaced.
describe("a route that sends the wallet's wSOL out and back", () => {
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const WSOL = "So11111111111111111111111111111111111111112";
  const SHARE = "SHARE111111111111111111111111111111111111111";
  const tx: HeliusEnhancedTx = {
    signature: "ROUNDTRIP", timestamp: 1794488319, type: "INITIALIZE_ACCOUNT", feePayer: "WALLET",
    tokenTransfers: [
      { fromUserAccount: "WALLET", toUserAccount: "POOL_A", mint: WSOL, tokenAmount: 0.012152641 },
      { fromUserAccount: "WALLET", toUserAccount: "APP", mint: USDC, tokenAmount: 0.002 },
      { fromUserAccount: "APP", toUserAccount: "APP_FEES", mint: USDC, tokenAmount: 0.002 },
      { fromUserAccount: "WALLET", toUserAccount: "POOL_B", mint: USDC, tokenAmount: 0.998 },
      { fromUserAccount: "POOL_B", toUserAccount: "WALLET", mint: WSOL, tokenAmount: 0.012152641 },
      { fromUserAccount: "POOL_A", toUserAccount: "WALLET", mint: SHARE, tokenAmount: 0.002655009 },
    ],
    nativeTransfers: [{ fromUserAccount: "WALLET", toUserAccount: "RENT", amount: 1488440 }],
  };

  it("reads USDC in and the share out; the wSOL that went out and back is no leg", () => {
    expect(extractSwapLegs(tx, "WALLET")).toEqual({ wallet: "WALLET", inMint: USDC, inAmount: 1, outMint: SHARE, outAmount: 0.002655009 });
  });

  it("a wSOL hop that comes back 2 lamports short is still no leg (Kimi 11-12)", () => {
    const short = { ...tx, tokenTransfers: tx.tokenTransfers.map((t, i) => (i === 4 ? { ...t, tokenAmount: 0.012152639 } : t)) };
    expect(extractSwapLegs(short, "WALLET")).toMatchObject({ inMint: USDC, inAmount: 1, outMint: SHARE });
  });

  it("a coin sent out and partly back counts only what the wallet lost", () => {
    const partial: HeliusEnhancedTx = { ...tx, tokenTransfers: [
      { fromUserAccount: "WALLET", toUserAccount: "POOL", mint: USDC, tokenAmount: 5 },
      { fromUserAccount: "POOL", toUserAccount: "WALLET", mint: USDC, tokenAmount: 1.5 },
      { fromUserAccount: "POOL", toUserAccount: "WALLET", mint: SHARE, tokenAmount: 0.01 },
    ] };
    expect(extractSwapLegs(partial, "WALLET")).toMatchObject({ inMint: USDC, inAmount: 3.5, outMint: SHARE, outAmount: 0.01 });
  });

  it("books it as a $1 swap", async () => {
    const repo = await repoWithWallet();
    const r = await bookSwap({ repo, tx, priceUsd: async () => null });
    expect(r.booked).toBe(true);
    const [s] = [...repo.swaps.values()].filter((s) => s.walletPubkey === "WALLET").sort((a, b) => a.ts.getTime() - b.ts.getTime());
    expect(s.usdSizeCents).toBe(100);
    expect(s.inMint).toBe(USDC);
  });
});

describe("a verifier that corrects the out-leg (a transfer-fee token arrived short)", () => {
  it("books the corrected amount, not the event's", async () => {
    const repo = await repoWithWallet();
    const r = await bookSwap({ repo, tx: fixture, priceUsd: prices, verify: async (a) => ({ ...a.legs, outAmount: 51480 }) });
    expect(r.booked).toBe(true);
    const [s] = await repo.unplantedSwaps("WALLET");
    expect(s.outAmount).toBe(51480);
  });
});

// 12-03 (Supabase egress, Kimi scope 1): one wallet read per transaction, the same first-match semantics.
describe("bookSwap reads the parties' wallets once", () => {
  it("one getWalletsAmong for all parties, no getWallet; it still books the known wallet", async () => {
    const repo = await repoWithWallet();
    let among = 0, single = 0;
    const realAmong = repo.getWalletsAmong.bind(repo);
    repo.getWalletsAmong = async (k: string[]) => { among++; return realAmong(k); };
    repo.getWallet = async () => { single++; return null; };
    const r = await bookSwap({ repo, tx: clone(), priceUsd: prices });
    expect(r.booked).toBe(true);
    expect(among).toBe(1);
    expect(single).toBe(0);
  });

  it("a revoked party falls through to the next known one in party order", async () => {
    const repo = await repoWithWallet();
    await repo.addWallet({ pubkey: "FEEPAYER", userPubkey: "U", delegationPda: "D2", dailyCapCents: 500 });
    await repo.setWalletStatus("FEEPAYER", "revoked");
    const tx = clone();
    tx.feePayer = "FEEPAYER";
    const r = await bookSwap({ repo, tx, priceUsd: prices });
    expect(r.booked && r.walletPubkey).toBe("WALLET");
  });

  it("no parties, no read", async () => {
    const repo = await repoWithWallet();
    let among = 0;
    repo.getWalletsAmong = async () => { among++; return new Map(); };
    const r = await bookSwap({ repo, tx: { signature: "S", timestamp: 1, type: "SWAP", feePayer: "", tokenTransfers: [] }, priceUsd: prices });
    expect(r.booked).toBe(false);
    expect(among).toBe(0);
  });
});
