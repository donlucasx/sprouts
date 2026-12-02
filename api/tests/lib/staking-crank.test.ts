import { describe, it, expect, vi, beforeEach } from "vitest";
import { address, generateKeyPairSigner, getCompiledTransactionMessageDecoder, type KeyPairSigner } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";

// 12-02 (rent C, owner ruling "User creates it when unstaking"): the crank reads the user's SKR account first; missing, it sends
// nothing and throws SkrAccountMissing (the row waits); present, it sends the withdraw alone, no puller-paid create.
const { chain } = vi.hoisted(() => ({ chain: { exists: false, blockhashReads: 0, sent: [] as unknown[], puller: null as KeyPairSigner | null } }));
vi.mock("@/lib/rpc", () => ({ rpc: () => ({
  getAccountInfo: () => ({ send: async () => ({ value: chain.exists ? { lamports: 2_039_280n, data: ["", "base64"] } : null }) }),
  getLatestBlockhash: () => ({ send: async () => { chain.blockhashReads++; return { value: { blockhash: "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi", lastValidBlockHeight: 1n } }; } }),
}) }));
vi.mock("@/lib/puller", () => ({ pullerSigner: async () => chain.puller }));
vi.mock("@/lib/confirm", () => ({ sendAndConfirmByPolling: async (tx: unknown) => { chain.sent.push(tx); return "sig"; } }));

import { crankWithdraw, SkrAccountMissing } from "@/lib/staking";
import { SKR_MINT } from "@/lib/constants";

const USER = address("DdpHknAJvVsG8HYTAN3ZmSLLiPh2GfXP2pMoJJFa1p9m");
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

beforeEach(async () => {
  chain.exists = false;
  chain.blockhashReads = 0;
  chain.sent = [];
  chain.puller = await generateKeyPairSigner();
});

describe("crankWithdraw (12-02, rent C)", () => {
  it("the user's SKR account missing: nothing built or sent, SkrAccountMissing", async () => {
    await expect(crankWithdraw(USER)).rejects.toBeInstanceOf(SkrAccountMissing);
    await expect(crankWithdraw(USER)).rejects.toMatchObject({ name: "SkrAccountMissing" });
    expect(chain.blockhashReads).toBe(0);
    expect(chain.sent).toEqual([]);
  });

  it("present: the withdraw alone is sent (no associated-token instruction), into the user's SKR account", async () => {
    chain.exists = true;
    await crankWithdraw(USER);
    expect(chain.sent.length).toBe(1);
    const tx = chain.sent[0] as { messageBytes: Uint8Array };
    const m = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as { staticAccounts: string[]; instructions: { programAddressIndex: number }[] };
    const keys = m.staticAccounts;
    const programs = m.instructions.map((ix) => keys[ix.programAddressIndex]);
    expect(programs).not.toContain(ATA_PROGRAM);
    expect(programs.length).toBe(1);
    const [ata] = await findAssociatedTokenPda({ owner: USER, mint: SKR_MINT, tokenProgram: TOKEN_PROGRAM_ADDRESS });
    expect(keys).toContain(ata);
  });
});
