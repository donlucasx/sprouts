import { describe, it, expect, beforeEach, beforeAll, vi } from "vitest";
import { MemoryRepo } from "@/db/memory";
import { setRepoForTests } from "@/db/repo";
import { issueSession } from "@/lib/session";
import {
  generateKeyPairSigner, signTransaction, partiallySignTransaction, getBase64EncodedWireTransaction, getBase64Encoder, getTransactionDecoder, getCompiledTransactionMessageDecoder,
  decompileTransactionMessage, appendTransactionMessageInstructions, prependTransactionMessageInstructions, compileTransaction, createNoopSigner, address,
  type KeyPairSigner, type Instruction,
} from "@solana/kit";
import { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstruction, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";

// 12-02 (rent C, owner ruling "User creates it when unstaking"): the SKR withdraw the user signs may lead with ONE create of their own
// SKR account, payer = owner = the user, only when the app asks (setupMax); the confirm peels exactly that one and nothing else.
const SP = 1_146_000_000n;
const RENT = 2_039_280n;
const { positionMock, chain } = vi.hoisted(() => ({
  positionMock: vi.fn(),
  chain: { ataExists: false, lamports: 100_000_000n, simErr: null as unknown, accountReads: 0, sims: 0 },
}));
vi.mock("@/lib/staking", async (orig) => ({ ...(await orig<object>()), readPosition: (...a: unknown[]) => positionMock(...a), sharePrice: vi.fn(async () => SP) }));
vi.mock("@/lib/jupiter", () => ({ priceUsd: vi.fn(async () => 0.0183) }));
vi.mock("@/lib/founder-alert", async (orig) => ({ ...(await orig<object>()), alertFounder: vi.fn(async () => {}) }));
vi.mock("@/lib/planting", () => ({ signatureStatus: async () => "confirmed" }));
vi.mock("@/lib/user-tx", async (orig) => ({ ...(await orig<object>()), waitConfirmed: async () => "confirmed" }));
vi.mock("@/lib/rpc", () => ({
  rpc: () => ({
    getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi", lastValidBlockHeight: 1n } }) }),
    getAccountInfo: () => ({ send: async () => { chain.accountReads++; return { value: chain.ataExists ? { lamports: RENT, data: ["", "base64"] } : null }; } }),
    getBalance: () => ({ send: async () => ({ value: chain.lamports }) }),
    simulateTransaction: () => ({ send: async () => { chain.sims++; return { value: { err: chain.simErr, logs: [] } }; } }),
    sendTransaction: () => ({ send: async () => "sig" }),
    isBlockhashValid: () => ({ send: async () => ({ value: true }) }),
  }),
}));

import { POST as build } from "@/app/api/withdraw/build/route";
import { POST as confirmRoute } from "@/app/api/withdraw/confirm/route";
import { SKR_MINT } from "@/lib/constants";
import { WITHDRAW_SETUP_SOL_MARGIN } from "@/lib/user-setup";
import { checkBeforeSigning, SignRefused } from "../fixtures/app/sign";

const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const SYSTEM = "11111111111111111111111111111111";
const STORE = "storenSbvkfzircixnaosc5CbzNZVrHJ6S3EKrS1yqR";
let user: KeyPairSigner;
let U: string;
let auth: Record<string, string>;
let repo: MemoryRepo;
const staked = (shares: bigint, unstakingRaw = 0n, unstakeTs: bigint | null = null) => ({ shares, stakedRaw: (shares * SP) / 1_000_000_000n, unstakingRaw, unstakeTs });
const post = (path: string, body: unknown) => new Request(`http://x${path}`, { method: "POST", headers: auth, body: JSON.stringify(body) });
const ataOf = async (owner: string, mint: string) => (await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0] as string;
const decode = (b64: string) => {
  const t = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  const m = getCompiledTransactionMessageDecoder().decode(t.messageBytes) as unknown as { staticAccounts: string[]; instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[] };
  return m.instructions.map((ix) => ({ program: m.staticAccounts[ix.programAddressIndex], accounts: (ix.accountIndices ?? []).map((i) => m.staticAccounts[i]), data: Array.from(ix.data ?? []) }));
};
const signAsUser = async (b64: string) => getBase64EncodedWireTransaction(await signTransaction([user.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(b64))));
/** The built transaction with `ixs` added (front or back), compiled again and signed by the user: what a hostile API could hand the wallet. */
const tampered = async (b64: string, ixs: Instruction[], where: "front" | "back") => {
  const t = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  const m = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(t.messageBytes));
  const changed = where === "front" ? prependTransactionMessageInstructions(ixs, m) : appendTransactionMessageInstructions(ixs, m);
  return getBase64EncodedWireTransaction(await partiallySignTransaction([user.keyPair], compileTransaction(changed)));   // another payer would sign too: partial
};
const skrCreate = async (o: { payer?: string; owner?: string; mint?: string } = {}) =>
  getCreateAssociatedTokenIdempotentInstruction({ payer: createNoopSigner(address(o.payer ?? U)), ata: address(await ataOf(o.owner ?? U, o.mint ?? SKR_MINT)), owner: address(o.owner ?? U), mint: address(o.mint ?? SKR_MINT) }) as Instruction;

beforeAll(async () => {
  user = await generateKeyPairSigner();
  U = user.address;
});

beforeEach(async () => {
  repo = new MemoryRepo();
  setRepoForTests(repo);
  await repo.upsertUser({ seedVaultPubkey: U, sgtMint: "M", skrName: null });
  await repo.setJoinedPosition(U, { shares: 0n, sharePrice: SP });
  const p = await repo.insertPlanting({ userPubkey: U, walletPubkey: "W", signature: "s", usdcPulledCents: 23, networkFeeCents: 3, status: "confirmed", aiLine: null },
    [{ asset: "SKR", usdcInCents: 20, amountOutRaw: 2_200_000_000n, staked: true, feeAmountRaw: 0n, feeCents: 0, rateAtPlanting: null, venue: null }]);
  await repo.setPlantingShares(p.id, { before: 0n, after: 2_000_000_000n, minted: 2_000_000_000n });
  auth = { authorization: `Bearer ${await issueSession(U, "M")}`, "content-type": "application/json" };
  positionMock.mockReset();
  positionMock.mockResolvedValue(staked(2_000_000_000n));
  Object.assign(chain, { ataExists: false, lamports: 100_000_000n, simErr: null, accountReads: 0, sims: 0 });
});

const built = async (body: object) => (await (await build(post("/api/withdraw/build", { mode: "earned", ...body }))).json()) as { transaction: string; shares: string; setupAccounts?: number };

describe("withdraw/build: the user's own SKR account create (12-02, rent C)", () => {
  it("no setupMax (0.1.12): today's bytes, the unstake alone, no setupAccounts in the answer, no chain read for it", async () => {
    const b = await built({});
    expect(decode(b.transaction).map((ix) => ix.program)).toEqual(["SKRskrmtL83pcL4YqLWt6iPefDqwXQWHSw9S9vz94BZ"]);
    expect("setupAccounts" in b).toBe(false);
    expect(chain.accountReads).toBe(0);
  });

  it("setupMax 1, the account missing, SOL enough: ONE leading CreateIdempotent [user, ata, user, SKR, system, token]; setupAccounts 1", async () => {
    const b = await built({ setupMax: 1 });
    const ixs = decode(b.transaction);
    expect(ixs.map((ix) => ix.program)).toEqual([ATA_PROGRAM, "SKRskrmtL83pcL4YqLWt6iPefDqwXQWHSw9S9vz94BZ"]);
    expect(ixs[0].accounts).toEqual([U, await ataOf(U, SKR_MINT), U, SKR_MINT, SYSTEM, TOKEN_PROGRAM_ADDRESS]);
    expect(ixs[0].data).toEqual([1]);
    expect(b.setupAccounts).toBe(1);
    expect(chain.sims).toBe(1);
  });

  it("never blocks: the account there, too little SOL, a failed simulation, or a count that is not 1: the unstake alone, setupAccounts 0", async () => {
    chain.ataExists = true;
    expect(await built({ setupMax: 1 })).toMatchObject({ setupAccounts: 0 });
    chain.ataExists = false;
    chain.lamports = RENT + BigInt(WITHDRAW_SETUP_SOL_MARGIN) - 1n;
    expect(await built({ setupMax: 1 })).toMatchObject({ setupAccounts: 0 });
    chain.lamports = RENT + BigInt(WITHDRAW_SETUP_SOL_MARGIN);
    expect(await built({ setupMax: 1 })).toMatchObject({ setupAccounts: 1 });
    chain.simErr = { InstructionError: [0, "Custom"] };
    const failed = await built({ setupMax: 1 });
    expect(failed.setupAccounts).toBe(0);
    expect(decode(failed.transaction).length).toBe(1);
    chain.simErr = null;
    for (const n of [0, 2, 7, 1.5]) expect(decode((await built({ setupMax: n })).transaction).length, String(n)).toBe(1);
  });
});

describe("the app's sign check (fixtures/app/sign.ts = app/src/lib/sign.ts) on what the build answers (12-02, rent C)", () => {
  it("the create + unstake passes with setupMax 1 (what the screen showed); refused with none; the plain unstake passes either way", async () => {
    const b = await built({ setupMax: 1 });
    expect(b.setupAccounts).toBe(1);
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b.transaction));
    await expect(checkBeforeSigning(tx, { kind: "withdraw", user: U, shares: String(b.shares), setupMax: 1 })).resolves.toBeUndefined();
    await expect(checkBeforeSigning(tx, { kind: "withdraw", user: U, shares: String(b.shares) })).rejects.toBeInstanceOf(SignRefused);
    const plain = await built({});
    const ptx = getTransactionDecoder().decode(getBase64Encoder().encode(plain.transaction));
    await expect(checkBeforeSigning(ptx, { kind: "withdraw", user: U, shares: String(plain.shares) })).resolves.toBeUndefined();
    await expect(checkBeforeSigning(ptx, { kind: "withdraw", user: U, shares: String(plain.shares), setupMax: 1 })).resolves.toBeUndefined();
  });
});

describe("withdraw/confirm: peels exactly that one create (12-02, rent C)", () => {
  beforeEach(() => positionMock.mockResolvedValueOnce(staked(2_000_000_000n)).mockResolvedValue(staked(1_919_720_768n, 92_000_000n, 1_790_000_000n)));

  it("the built create + unstake, signed: the basket is recorded", async () => {
    const b = await built({ setupMax: 1 });
    expect(b.setupAccounts).toBe(1);
    const r = await confirmRoute(post("/api/withdraw/confirm", { signedTransaction: await signAsUser(b.transaction) }));
    expect(r.status).toBe(200);
    expect(await repo.pendingWithdrawal(U)).not.toBeNull();
  });

  it("refused (nothing sent or recorded): another payer, another owner, another mint, two creates, a create after the unstake", async () => {
    const other = (await generateKeyPairSigner()).address;
    const plain = (await built({})).transaction;
    const cases: [string, string][] = [
      ["payer", await tampered(plain, [await skrCreate({ payer: other })], "front")],
      ["owner", await tampered(plain, [await skrCreate({ owner: other })], "front")],
      ["mint", await tampered(plain, [await skrCreate({ mint: STORE })], "front")],
      ["two", await tampered(plain, [await skrCreate(), await skrCreate()], "front")],
      ["after", await tampered(plain, [await skrCreate()], "back")],
    ];
    for (const [name, signed] of cases) {
      const r = await confirmRoute(post("/api/withdraw/confirm", { signedTransaction: signed }));
      expect(r.status, name).toBe(400);
      expect(await repo.pendingWithdrawal(U), name).toBeNull();
    }
  });
});
