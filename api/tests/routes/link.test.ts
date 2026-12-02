import { describe, it, expect, beforeEach, beforeAll, vi } from "vitest";
import { MemoryRepo } from "@/db/memory";
import { setRepoForTests } from "@/db/repo";
import { issueSession } from "@/lib/session";
import { getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, getBase64EncodedWireTransaction, generateKeyPairSigner, signTransaction, decompileTransactionMessage, prependTransactionMessageInstructions, compileTransaction, address, type KeyPairSigner } from "@solana/kit";

// K-M4: the confirm reads the delegation's terms back. The chain here answers each delegation with the header its PDA was derived
// from (recorded whenever delegationPda runs) and the approve-once terms: $5 a day, one day, no expiry, USDC, the wallet's authority.
const { chainHeaders, onChain } = vi.hoisted(() => ({ chainHeaders: new Map<string, { delegator: string; delegatee: string }>(), onChain: { override: {} as Record<string, unknown> } }));
vi.mock("@/lib/subscriptions", async (orig) => {
  const real = await orig<typeof import("@/lib/subscriptions")>();
  const { findSubscriptionAuthorityPda } = await import("@solana/subscriptions");
  const { USDC_MINT } = await import("@/lib/constants");
  const chainRead = async (pda?: unknown) => {
    const h = chainHeaders.get(String(pda));
    const authority = h ? (await findSubscriptionAuthorityPda({ user: h.delegator as never, tokenMint: USDC_MINT }))[0] : undefined;
    return { exists: true, amountPerPeriodRaw: 5_000_000n, pulledInPeriodRaw: 0n, periodStartTs: 0n, periodLengthS: 86_400n, expiryTs: 0n, mint: USDC_MINT, subscriptionAuthority: authority, ...(h ?? {}), ...onChain.override };
  };
  const readDelegation = vi.fn(chainRead);
  return {
    ...real,
    chainRead,
    delegationPda: async (a: Parameters<typeof real.delegationPda>[0]) => { const p = await real.delegationPda(a); chainHeaders.set(p, { delegator: a.delegator, delegatee: a.delegatee }); return p; },
    readDelegation,
    // The confirm's poll now lives in lib/subscriptions (Task 19) and calls readDelegation inside the module, past this mock;
    // it answers what the mocked read says, so the tests below keep steering it through readDelegation.
    waitForDelegation: vi.fn(async (pda: unknown) => readDelegation(pda)),
    readSubscriptionAuthority: vi.fn(async () => ({ exists: false })),
    readUsdcAtaExists: vi.fn(async () => true),
    readUsdcBalanceRaw: vi.fn(async () => 0n),
    readUsdcApproved: vi.fn(async () => true),
  };
});
vi.mock("@/lib/helius", () => ({ heliusAddAddress: vi.fn(async () => undefined) }));
// The per-address limiter has its own tests; these exercise the link flow, which now makes more requests than one window allows.
vi.mock("@/lib/auth-guard", async (orig) => ({ ...(await orig<object>()), rateLimited: () => false }));
vi.mock("@/lib/puller", () => ({ pullerSigner: vi.fn(async () => ({ address: "4wiD3N7FrBNJSmZUQDkGHM4CsvDrvyvx7G1FApLGEbJ1" })) }));
const { simulateMock, sendMock } = vi.hoisted(() => ({ simulateMock: vi.fn(async () => ({ value: { err: null as unknown, logs: [] as string[] } })), sendMock: vi.fn(async (): Promise<string> => "sig") }));
vi.mock("@/lib/rpc", () => ({
  rpc: () => ({
    getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi", lastValidBlockHeight: 1n } }) }),
    sendTransaction: () => ({ send: sendMock }),
    simulateTransaction: () => ({ send: simulateMock }),
  }),
}));


/** What Phantom does before it signs (2026-09-29): prepends its own priority fee to the transaction the API built. */
function withWalletPriorityFee(b64tx: string) {
  const t = getTransactionDecoder().decode(getBase64Encoder().encode(b64tx));
  const m = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(t.messageBytes));
  const fee = { programAddress: address("ComputeBudget111111111111111111111111111111"), accounts: [], data: new Uint8Array([3, 0x10, 0x27, 0, 0, 0, 0, 0, 0]) };
  return compileTransaction(prependTransactionMessageInstructions([fee], m));
}

import { POST as newCode } from "@/app/api/link/new/route";
import { GET as getTx } from "@/app/api/link/[code]/route";
import { POST as confirm } from "@/app/api/link/confirm/route";

// The wallet is a throwaway keypair so a test can sign the approval the GET builds (Task 5).
let WALLET = "9H7ChDC2o32wC8jcpVDjLGQhwyx1hmLW1fiCjsjUuzFm";
let walletKeyPair: KeyPairSigner;
const OTHER = "8KiTtZXjcpxUGuH93G12iMVNcTYteTbRvaovdeQdfjc6";

beforeAll(async () => {
  process.env.SESSION_SECRET ??= "test-secret-test-secret-test-secret";
  process.env.HELIUS_WEBHOOK_ID ??= "hook-1";
  walletKeyPair = await generateKeyPairSigner();
  WALLET = walletKeyPair.address;
});

async function mintCode(repo: MemoryRepo) {
  const token = await issueSession("U", "M");
  const res = await newCode(new Request("http://x/api/link/new", { method: "POST", headers: { authorization: `Bearer ${token}` } }));
  return (await res.json()) as { code: string; expiresAt: string };
}

/** How many instructions a base64 wire transaction carries (the approval is v0, so the compiled message has them inline). */
function instructionCount(b64: string): number {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  return "instructions" in message ? message.instructions.length : -1;
}

describe("link flow", () => {
  let repo: MemoryRepo;

  beforeEach(async () => {
    repo = new MemoryRepo();
    setRepoForTests(repo);
    await repo.upsertUser({ seedVaultPubkey: "U", sgtMint: "M", skrName: "lucas.skr" });
  });

  it("issues a code, returns an unsigned transaction, links on confirm", async () => {
    const c = await mintCode(repo);
    expect(c.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    expect(typeof t.transaction).toBe("string");
    expect(t.cap).toBe(500);
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET }) }));
    expect(await r.json()).toEqual({ linked: true, skrName: "lucas.skr" });
    expect((await repo.getWallet(WALLET))?.userPubkey).toBe("U");
    expect((await repo.getWallet(WALLET))?.delegationPda).toBe(t.delegationPda);
    // the wallet row carries the webhook outcome, not only the event (the first real link on 09-28 showed false on the row, true on the event)
    expect((await repo.getWallet(WALLET))?.webhookAdded).toBe(true);
  });

  it("10-26: the built approval says how much USDC the wallet holds and what the first planting needs, for the page's note", async () => {
    const { readUsdcBalanceRaw, readUsdcAtaExists } = await import("@/lib/subscriptions");
    const c = await mintCode(repo);
    const get = async () => (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    vi.mocked(readUsdcBalanceRaw).mockResolvedValueOnce(1_250_000n);
    const t = await get();
    expect(t.usdcRaw).toBe("1250000");
    // a user who never planted: the first planting's lower bar (domain/threshold.ts), not the $2 rule
    expect(t.usdcNeedCents).toBe(50);
    // no USDC account: zero without a read
    vi.mocked(readUsdcAtaExists).mockResolvedValueOnce(false);
    expect((await get()).usdcRaw).toBe("0");
    // a failed read: null, so the page shows no note rather than a wrong zero
    vi.mocked(readUsdcBalanceRaw).mockRejectedValueOnce(new Error("rpc down"));
    expect((await get()).usdcRaw).toBeNull();
  });

  it("still links when the webhook add fails, and the row says so", async () => {
    const { heliusAddAddress } = await import("@/lib/helius");
    const mock = heliusAddAddress as unknown as { mockRejectedValueOnce: (e: unknown) => void };
    mock.mockRejectedValueOnce(new Error("helius down"));
    const c = await mintCode(repo);
    await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) });
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET }) }));
    expect(r.status).toBe(200);
    expect((await repo.getWallet(WALLET))?.webhookAdded).toBe(false);
  });

  it("residual O3: a webhook add failure that quotes the Helius webhook URL is logged without the api key", async () => {
    const { heliusAddAddress } = await import("@/lib/helius");
    const mock = heliusAddAddress as unknown as { mockRejectedValueOnce: (e: unknown) => void };
    mock.mockRejectedValueOnce(new TypeError("Failed to parse URL from https://api.helius.xyz/v0/webhooks/hook-1?api-key=FAKEHOOKKEY-9999"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const c = await mintCode(repo);
      await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) });
      const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET }) }));
      expect(r.status).toBe(200);
      const line = spy.mock.calls.map((a) => a.join(" ")).find((l) => l.includes("helius add address failed"));
      expect(line).toBeDefined();
      expect(line).not.toContain("FAKEHOOKKEY");
      expect(line).toContain("api-key=[redacted]");
    } finally { spy.mockRestore(); }
  });

  it("re-link: a wallet with an existing authority gets a one-instruction approval instead of a re-init", async () => {
    const { readSubscriptionAuthority } = await import("@/lib/subscriptions");
    const mock = readSubscriptionAuthority as unknown as { mockResolvedValue: (v: unknown) => void };
    mock.mockResolvedValue({ exists: true, initId: 42n });
    try {
      const c = await mintCode(repo);
      const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
      expect(instructionCount(t.transaction)).toBe(1);
    } finally {
      mock.mockResolvedValue({ exists: false });
    }
  });

  // 10-27 (wallet BTDG): the wallet's own revoke-approvals tool cleared the USDC delegate; the re-link puts it back and confirm sends it.
  it("re-link: a wallet whose USDC approval was removed gets a token Approve of its authority in front of the create", async () => {
    const subs = await import("@/lib/subscriptions");
    vi.mocked(subs.readSubscriptionAuthority).mockResolvedValue({ exists: true, initId: 42n });
    vi.mocked(subs.readUsdcApproved).mockResolvedValue(false);
    try {
      const c = await mintCode(repo);
      const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
      expect(instructionCount(t.transaction)).toBe(2);
      const signed = getBase64EncodedWireTransaction(await signTransaction([walletKeyPair.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(t.transaction))));
      const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET, signedTransaction: signed }) }));
      expect(r.status).toBe(200);
    } finally {
      vi.mocked(subs.readSubscriptionAuthority).mockResolvedValue({ exists: false });
      vi.mocked(subs.readUsdcApproved).mockResolvedValue(true);
    }
  });

  it("confirm refuses, unsent, a posted approval carrying any other token instruction (a transfer out of the wallet)", async () => {
    const { getTransferInstruction } = await import("@solana-program/token");
    const { usdcAta } = await import("@/lib/subscriptions");
    const c = await mintCode(repo);
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(t.transaction));
    const m = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(tx.messageBytes));
    const steal = getTransferInstruction({ source: await usdcAta(walletKeyPair.address), destination: address(OTHER), authority: walletKeyPair, amount: 1n });
    const signed = getBase64EncodedWireTransaction(await signTransaction([walletKeyPair.keyPair], compileTransaction(prependTransactionMessageInstructions([steal], m))));
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET, signedTransaction: signed }) }));
    expect(r.status).toBe(400);
    expect(await repo.getWallet(WALLET)).toBeNull();
  });

  it("a fresh wallet gets the two-instruction approval (init the authority, then the delegation)", async () => {
    const c = await mintCode(repo);
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    expect(instructionCount(t.transaction)).toBe(2);
  });

  it("a fresh wallet with no USDC account gets three instructions: the account is created in the same approval (the Saga, 2026-09-29)", async () => {
    const { readUsdcAtaExists } = await import("@/lib/subscriptions");
    (readUsdcAtaExists as unknown as { mockResolvedValueOnce: (v: unknown) => void }).mockResolvedValueOnce(false);
    const c = await mintCode(repo);
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    expect(instructionCount(t.transaction)).toBe(3);
  });

  it("a wallet with no SOL is told so before any wallet is asked, and the code stays free for another wallet (MetaMask, 2026-09-29)", async () => {
    simulateMock.mockResolvedValueOnce({ value: { err: "AccountNotFound", logs: [] } });
    const c = await mintCode(repo);
    const r = await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/needs a little SOL/);
    const again = await getTx(new Request(`http://x/api/link/${c.code}?wallet=${OTHER}`), { params: Promise.resolve({ code: c.code }) });
    expect(again.status).toBe(200);
  });

  it("any other failing simulation is refused with the reason, the code still free", async () => {
    simulateMock.mockResolvedValueOnce({ value: { err: { InstructionError: [1, { Custom: 136 }] }, logs: ["Program log: stale"] } });
    const c = await mintCode(repo);
    const r = await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/would fail on chain/);
    expect((await repo.peekLinkCode(c.code))!.walletPubkey).toBeNull();
  });

  it("a code another wallet already used says to get a new one", async () => {
    const c = await mintCode(repo);
    await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) });
    const r = await getTx(new Request(`http://x/api/link/${c.code}?wallet=${OTHER}`), { params: Promise.resolve({ code: c.code }) });
    expect(r.status).toBe(409);
    expect((await r.json()).error).toBe("This code was already used with another wallet. Get a new code in the app, then try again.");
  });

  // Review I3: a wallet linked before (revoked, or re-approving) must re-link, not 500 on the row after the code is burned.
  it("re-linking a revoked wallet reactivates it with the new delegation and keeps its ledger", async () => {
    const OLD = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
    await repo.addWallet({ pubkey: WALLET, userPubkey: "U", delegationPda: OLD, dailyCapCents: 500 });
    await repo.bumpLedger(WALLET, "SKR", 215);
    await repo.setWalletStatus(WALLET, "revoked");
    const c = await mintCode(repo);
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET }) }));
    expect(r.status).toBe(200);
    const row = await repo.getWallet(WALLET);
    expect(row?.status).toBe("active");
    expect(row?.delegationPda).toBe(t.delegationPda);
    expect(row?.delegationPda).not.toBe(OLD);
    expect(row?.ledgerCents).toEqual({ SKR: 215 });
  });

  it("refuses a wallet that another Seeker still holds", async () => {
    await repo.upsertUser({ seedVaultPubkey: "U2", sgtMint: "M2", skrName: null });
    await repo.addWallet({ pubkey: WALLET, userPubkey: "U2", delegationPda: "11111111111111111111111111111111", dailyCapCents: 500 });
    const c = await mintCode(repo);
    const res = await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) });
    expect(res.status).toBe(409);
    expect(await repo.peekLinkCode(c.code)).not.toBeNull();
  });

  // Review I4: a wallet must hold one delegation to the puller; re-approving revokes the live one in the same transaction.
  it("re-linking a wallet whose delegation is still live revokes it in the same approval", async () => {
    const { readSubscriptionAuthority } = await import("@/lib/subscriptions");
    const auth = readSubscriptionAuthority as unknown as { mockResolvedValue: (v: unknown) => void };
    auth.mockResolvedValue({ exists: true, initId: 42n });
    try {
      await repo.addWallet({ pubkey: WALLET, userPubkey: "U", delegationPda: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", dailyCapCents: 500 });
      const c = await mintCode(repo);
      const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
      // revoke the old delegation, then create the new one (the authority exists, so no init)
      expect(instructionCount(t.transaction)).toBe(2);
      expect(t.revokes).toBe("7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs");
    } finally {
      auth.mockResolvedValue({ exists: false });
    }
  });

  // Task 5 [A3]: the phone's own wallet signs the approval and posts it; the API checks it is the wallet's own approval before sending.
  it("confirm can carry the signed approval and send it before waiting for the delegation", async () => {
    const c = await mintCode(repo);
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`, { headers: { "x-forwarded-for": "10.0.0.5" } }), { params: Promise.resolve({ code: c.code }) })).json();
    const signed = getBase64EncodedWireTransaction(await signTransaction([walletKeyPair.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(t.transaction))));
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET, signedTransaction: signed }) }));
    expect(r.status).toBe(200);
    expect((await repo.getWallet(WALLET))?.status).toBe("active");
  });

  // 12-02 (app-wide audit 1.8, Kimi 5): as relink/confirm, a live old delegation must be revoked in the same transaction.
  it("confirm refuses, unsent, a signed approval that leaves the wallet's live old delegation in place; the builder's own (with the revoke) links", async () => {
    const c = await mintCode(repo);
    // The approval is fetched before the wallet row exists, so the builder prepends no revoke
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    await repo.addWallet({ pubkey: WALLET, userPubkey: "U", delegationPda: "11111111111111111111111111111112", dailyCapCents: 500 });
    const signed = getBase64EncodedWireTransaction(await signTransaction([walletKeyPair.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(t.transaction))));
    sendMock.mockClear();
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET, signedTransaction: signed }) }));
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ code: "relink_keeps_old" });
    expect(sendMock).not.toHaveBeenCalled();
    // A new code fetched now: the builder sees the live delegation and revokes it in the same approval
    const c2 = await mintCode(repo);
    const t2 = await (await getTx(new Request(`http://x/api/link/${c2.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c2.code }) })).json();
    const signed2 = getBase64EncodedWireTransaction(await signTransaction([walletKeyPair.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(t2.transaction))));
    const r2 = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c2.code, wallet: WALLET, signedTransaction: signed2 }) }));
    expect(r2.status).toBe(200);
  });

  it("confirm accepts a signed approval that creates the USDC account first", async () => {
    const { readUsdcAtaExists } = await import("@/lib/subscriptions");
    (readUsdcAtaExists as unknown as { mockResolvedValueOnce: (v: unknown) => void }).mockResolvedValueOnce(false);
    const c = await mintCode(repo);
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    expect(instructionCount(t.transaction)).toBe(3);
    const signed = getBase64EncodedWireTransaction(await signTransaction([walletKeyPair.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(t.transaction))));
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET, signedTransaction: signed }) }));
    expect(r.status).toBe(200);
  });

  it("confirm accepts the approval after the wallet prepends its own priority fee (Phantom, 2026-09-29)", async () => {
    const c = await mintCode(repo);
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    const signed = getBase64EncodedWireTransaction(await signTransaction([walletKeyPair.keyPair], withWalletPriorityFee(t.transaction)));
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET, signedTransaction: signed }) }));
    expect(r.status).toBe(200);
  });

  it("confirm refuses a posted transaction that is not the wallet's own approval", async () => {
    const c = await mintCode(repo);
    await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`, { headers: { "x-forwarded-for": "10.0.0.6" } }), { params: Promise.resolve({ code: c.code }) });
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET, signedTransaction: "AAAA" }) }));
    expect(r.status).toBe(400);
    expect(await repo.peekLinkCode(c.code)).not.toBeNull();
  });

  it("binds the code to the first wallet that fetches it", async () => {
    const c = await mintCode(repo);
    await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) });
    const second = await getTx(new Request(`http://x/api/link/${c.code}?wallet=${OTHER}`), { params: Promise.resolve({ code: c.code }) });
    expect(second.status).toBe(409);
  });

  it("does not burn the code when the delegation is not on chain yet", async () => {
    const { readDelegation } = await import("@/lib/subscriptions");
    (readDelegation as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue({ exists: false, amountPerPeriodRaw: 0n, pulledInPeriodRaw: 0n, periodStartTs: 0n, periodLengthS: 0n });
    const c = await mintCode(repo);
    await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) });
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET, waitMs: 0 }) }));
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "No delegation found for this wallet yet. Sign the approval first.", code: "no_delegation" });   // P8: English text unchanged (0.1.12 matches its stem), code added
    expect(await repo.peekLinkCode(c.code)).not.toBeNull();
    const { chainRead } = (await import("@/lib/subscriptions")) as unknown as { chainRead: (p?: unknown) => Promise<unknown> };
    (readDelegation as unknown as { mockImplementation: (v: unknown) => void }).mockImplementation(chainRead);
  });

  // P9 (Spanish): a 0.1.13 app asking in Spanish reads Spanish with the same code and status; a 0.1.12-shaped request (no
  // accept-language) gets exactly the English stem the old app's retry matches.
  it("P9: the not-on-chain 409 is Spanish for accept-language es, the 0.1.12 English stem without the header", async () => {
    const { readDelegation, chainRead } = (await import("@/lib/subscriptions")) as unknown as { readDelegation: { mockResolvedValue: (v: unknown) => void; mockImplementation: (v: unknown) => void }; chainRead: unknown };
    readDelegation.mockResolvedValue({ exists: false, amountPerPeriodRaw: 0n, pulledInPeriodRaw: 0n, periodStartTs: 0n, periodLengthS: 0n });
    const c = await mintCode(repo);
    await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) });
    const body = JSON.stringify({ code: c.code, wallet: WALLET, waitMs: 0 });
    const es = await confirm(new Request("http://x/api/link/confirm", { method: "POST", headers: { "accept-language": "es", "x-sprouts-app": "0.1.13" }, body }));
    expect(es.status).toBe(409);
    expect(await es.json()).toEqual({ error: "Aún no se encontró una delegación para esta billetera. Primero firma la aprobación.", code: "no_delegation" });
    const old = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body }));
    expect(old.status).toBe(409);
    const oldBody = await old.text();
    expect(oldBody).toBe(JSON.stringify({ error: "No delegation found for this wallet yet. Sign the approval first.", code: "no_delegation" }));
    expect((JSON.parse(oldBody) as { error: string }).error.startsWith("No delegation found")).toBe(true);
    // the link_failed events stay English whatever the user read (ops and alerts read them)
    const failed = repo.events.filter((x) => x.kind === "link_failed").map((x) => (x.detail as { error: string }).error);
    expect(failed.every((e) => e.startsWith("No delegation found"))).toBe(true);
    readDelegation.mockImplementation(chainRead);
  });

  // 11-01 (Kimi MED, user-d.skr): the send's reason was only logged and lost; the user was told to sign what they had signed.
  it("a posted approval the network refused: the 409 keeps the retry's stem, says why, and the link_failed event stores it", async () => {
    const { readDelegation, chainRead } = (await import("@/lib/subscriptions")) as unknown as { readDelegation: { mockResolvedValue: (v: unknown) => void; mockImplementation: (v: unknown) => void }; chainRead: unknown };
    readDelegation.mockResolvedValue({ exists: false, amountPerPeriodRaw: 0n, pulledInPeriodRaw: 0n, periodStartTs: 0n, periodLengthS: 0n });
    sendMock.mockRejectedValueOnce(Object.assign(new Error("Solana error #-32002; Decode this error by running `npx @solana/errors decode -- -32002`"), {
      context: { err: "BlockhashNotFound", __serverMessage: "Transaction simulation failed: Blockhash not found", logs: [] },
    }));
    const c = await mintCode(repo);
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    const signed = getBase64EncodedWireTransaction(await signTransaction([walletKeyPair.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(t.transaction))));
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET, signedTransaction: signed, waitMs: 0 }) }));
    expect(r.status).toBe(409);
    const body = (await r.json()) as { error: string; code?: string };
    // 11-26: an expired blockhash has its own code (a 0.1.13 app fetches a new approval); the English is unchanged (0.1.12 matches the stem)
    expect(body.code).toBe("blockhash_expired");
    const error = body.error;
    expect(error).toBe("No delegation found: the network did not accept the approval (BlockhashNotFound; Transaction simulation failed: Blockhash not found). Nothing was linked. Try again.");
    expect(error.startsWith("No delegation found")).toBe(true);
    const e = repo.events.find((x) => x.kind === "link_failed")!;
    expect((e.detail as { error: string }).error).toContain("BlockhashNotFound");
    readDelegation.mockImplementation(chainRead);
  });

  // 11-26 (Kimi scope 2 B): the code is decided by the send's error; every other refusal stays no_delegation, the code stays live for a
  // second GET (bound to the same wallet), and Spanish reads the new line.
  it("blockhash_expired only for an expired blockhash; other refusals stay no_delegation; the code survives for a rebuild; Spanish", async () => {
    const { readDelegation, chainRead } = (await import("@/lib/subscriptions")) as unknown as { readDelegation: { mockResolvedValue: (v: unknown) => void; mockImplementation: (v: unknown) => void }; chainRead: unknown };
    readDelegation.mockResolvedValue({ exists: false, amountPerPeriodRaw: 0n, pulledInPeriodRaw: 0n, periodStartTs: 0n, periodLengthS: 0n });
    const c = await mintCode(repo);
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    const signed = getBase64EncodedWireTransaction(await signTransaction([walletKeyPair.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(t.transaction))));
    const post = (headers: Record<string, string> = {}) => confirm(new Request("http://x/api/link/confirm", { method: "POST", headers, body: JSON.stringify({ code: c.code, wallet: WALLET, signedTransaction: signed, waitMs: 0 }) }));
    // kit's shape: a -32002 preflight failure whose cause carries the transaction error 7050008 (no err, no logs)
    sendMock.mockRejectedValueOnce(Object.assign(new Error("Solana error #-32002"), { context: { __code: -32002 }, cause: { context: { __code: 7050008 } } }));
    const es = await post({ "accept-language": "es" });
    expect(es.status).toBe(409);
    expect(await es.json()).toEqual({ error: "No se encontró la delegación: la aprobación tardó demasiado en llegar a la red (transaction error #7050008). No se vinculó nada. Apruébala una vez más.", code: "blockhash_expired" });
    sendMock.mockRejectedValueOnce(Object.assign(new Error("Solana error #-32002"), { context: { err: { InstructionError: [0, { Custom: 1 }] }, logs: ["Program log: Error: insufficient funds"] } }));
    const other = await post();
    expect(other.status).toBe(409);
    expect(((await other.json()) as { code: string }).code).toBe("no_delegation");
    // the code is not burned and stays bound to this wallet: the app's second GET builds a fresh approval for the same delegation
    expect(await repo.peekLinkCode(c.code)).toMatchObject({ walletPubkey: WALLET });
    const again = await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { delegationPda: string }).delegationPda).toBe(t.delegationPda);
    readDelegation.mockImplementation(chainRead);
  });

  it("a posted approval that sent but is not on chain yet: says so, and that trying again is safe", async () => {
    const { readDelegation, chainRead } = (await import("@/lib/subscriptions")) as unknown as { readDelegation: { mockResolvedValue: (v: unknown) => void; mockImplementation: (v: unknown) => void }; chainRead: unknown };
    readDelegation.mockResolvedValue({ exists: false, amountPerPeriodRaw: 0n, pulledInPeriodRaw: 0n, periodStartTs: 0n, periodLengthS: 0n });
    const c = await mintCode(repo);
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    const signed = getBase64EncodedWireTransaction(await signTransaction([walletKeyPair.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(t.transaction))));
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET, signedTransaction: signed, waitMs: 0 }) }));
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "No delegation found yet: your approval was sent but is not on chain. Trying again is safe.", code: "no_delegation" });
    readDelegation.mockImplementation(chainRead);
  });

  it("a re-posted approval that already landed links normally (the send's 'already processed' is not a failure)", async () => {
    sendMock.mockRejectedValueOnce(Object.assign(new Error("Solana error #-32002"), { context: { err: "AlreadyProcessed", logs: [] } }));
    const c = await mintCode(repo);
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    const signed = getBase64EncodedWireTransaction(await signTransaction([walletKeyPair.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(t.transaction))));
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET, signedTransaction: signed }) }));
    expect(r.status).toBe(200);
  });

  it("K-M4: confirm reads the delegation's terms back (amount, period, expiry, mint, authority, delegator, delegatee) and fails closed", async () => {
    const { USDC_MINT } = await import("@/lib/constants");
    for (const bad of [{ amountPerPeriodRaw: 50_000_000n }, { periodLengthS: 3_600n }, { expiryTs: 1n }, { mint: "So11111111111111111111111111111111111111112" }, { subscriptionAuthority: OTHER }, { delegator: OTHER }, { delegatee: OTHER }, { mint: undefined }]) {
      onChain.override = bad;
      const c = await mintCode(repo);
      await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) });
      const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET, waitMs: 0 }) }));
      expect(r.status).toBe(409);
      expect((await r.json()).error).toBe("This approval is not the one Sprouts asked for. Nothing was linked; get a new code in the app.");
      expect(await repo.getWallet(WALLET)).toBeNull();
      expect(await repo.peekLinkCode(c.code)).not.toBeNull();   // the code is not burned
    }
    onChain.override = { mint: USDC_MINT };   // positive control
    const c = await mintCode(repo);
    await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) });
    expect((await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: c.code, wallet: WALLET, waitMs: 0 }) }))).status).toBe(200);
    onChain.override = {};
  });

  it("refuses an unknown or used code", async () => {
    const r = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code: "ZZZZZZ", wallet: WALLET }) }));
    expect(r.status).toBe(404);
  });

  // Security R207 #5: the page shows whose garden a code links into before any wallet is asked.
  it("a code with no wallet answers only whose garden it links into, and binds nothing", async () => {
    const c = await mintCode(repo);
    const r = await getTx(new Request(`http://x/api/link/${c.code.toLowerCase()}`), { params: Promise.resolve({ code: c.code.toLowerCase() }) });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ owner: "lucas.skr" });
    expect((await repo.peekLinkCode(c.code))!.walletPubkey).toBeNull();
  });

  it("an owner with no .skr name is shown by the first and last four of the Seed Vault key", async () => {
    const SV = "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs";
    await repo.upsertUser({ seedVaultPubkey: SV, sgtMint: "M3", skrName: null });
    const token = await issueSession(SV, "M3");
    const { code } = await (await newCode(new Request("http://x/api/link/new", { method: "POST", headers: { authorization: `Bearer ${token}` } }))).json();
    expect(await (await getTx(new Request(`http://x/api/link/${code}`), { params: Promise.resolve({ code }) })).json()).toEqual({ owner: "7vfC...voxs" });
  });

  it("the preview of an unknown code is a 404", async () => {
    const r = await getTx(new Request("http://x/api/link/ZZZZZZ"), { params: Promise.resolve({ code: "ZZZZZZ" }) });
    expect(r.status).toBe(404);
  });

  it("the approval names the same owner, so the page can check it against what the user confirmed", async () => {
    const c = await mintCode(repo);
    const t = await (await getTx(new Request(`http://x/api/link/${c.code}?wallet=${WALLET}`), { params: Promise.resolve({ code: c.code }) })).json();
    expect(t.owner).toBe("lucas.skr");
  });

  it("requires a session to mint a code", async () => {
    expect((await newCode(new Request("http://x/api/link/new", { method: "POST" }))).status).toBe(401);
  });

  // The leash PDA is seeded by the garden's key, so these two tests use a garden whose id is a real address.
  const GARDEN = "FoFUtBCi8Z7g8Nb5bsbY4fSH1NDXiRenp77MA2TBTNMG";
  async function gardenCode() {
    await repo.upsertUser({ seedVaultPubkey: GARDEN, sgtMint: "M2", skrName: null });
    const res = await newCode(new Request("http://x/api/link/new", { method: "POST", headers: { authorization: `Bearer ${await issueSession(GARDEN, "M2")}` } }));
    return (await res.json()) as { code: string };
  }
  it("after go-live (LEASH_LIVE=1) a new link's delegatee is the leash PDA of (wallet, garden), and confirm records link_model leash", async () => {
    process.env.LEASH_LIVE = "1";
    try {
      const { code } = await gardenCode();
      const res = await getTx(new Request(`http://x/api/link/${code}?wallet=${WALLET}`), { params: Promise.resolve({ code }) });
      const body = await res.json();
      const { leashPda } = await import("@/lib/leash");
      expect(body.delegatee).toBe(await leashPda(address(WALLET), address(GARDEN)));
      expect(body.puller).toBe("4wiD3N7FrBNJSmZUQDkGHM4CsvDrvyvx7G1FApLGEbJ1");
      const ok = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code, wallet: WALLET, waitMs: 0 }) }));
      expect(ok.status).toBe(200);
      expect((await repo.getWallet(WALLET))!.linkModel).toBe("leash");
    } finally { delete process.env.LEASH_LIVE; }
  });
  it("before go-live the delegatee stays the puller and the link is a puller link", async () => {
    const { code } = await gardenCode();
    const body = await (await getTx(new Request(`http://x/api/link/${code}?wallet=${WALLET}`), { params: Promise.resolve({ code }) })).json();
    expect(body.delegatee).toBe("4wiD3N7FrBNJSmZUQDkGHM4CsvDrvyvx7G1FApLGEbJ1");
    await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code, wallet: WALLET, waitMs: 0 }) }));
    expect((await repo.getWallet(WALLET))!.linkModel).toBe("puller");
  });
  it("fix round 1 (I3): link_model is leash only on a positive match; a code bound to a rotated puller confirms as puller", async () => {
    const { pullerSigner } = await import("@/lib/puller");
    const { code } = await gardenCode();
    await getTx(new Request(`http://x/api/link/${code}?wallet=${WALLET}`), { params: Promise.resolve({ code }) });   // bound to puller 4wiD...
    vi.mocked(pullerSigner).mockResolvedValue({ address: "8KiTtZXjcpxUGuH93G12iMVNcTYteTbRvaovdeQdfjc6" } as Awaited<ReturnType<typeof pullerSigner>>);
    try {
      const ok = await confirm(new Request("http://x/api/link/confirm", { method: "POST", body: JSON.stringify({ code, wallet: WALLET, waitMs: 0 }) }));
      expect(ok.status).toBe(200);
      expect((await repo.getWallet(WALLET))!.linkModel).toBe("puller");
    } finally {
      vi.mocked(pullerSigner).mockResolvedValue({ address: "4wiD3N7FrBNJSmZUQDkGHM4CsvDrvyvx7G1FApLGEbJ1" } as Awaited<ReturnType<typeof pullerSigner>>);
    }
  });
  it("fix round 1: a code bound before go-live and fetched again after it says to get a new code", async () => {
    const { code } = await gardenCode();
    expect((await getTx(new Request(`http://x/api/link/${code}?wallet=${WALLET}`), { params: Promise.resolve({ code }) })).status).toBe(200);
    process.env.LEASH_LIVE = "1";
    try {
      const again = await getTx(new Request(`http://x/api/link/${code}?wallet=${WALLET}`), { params: Promise.resolve({ code }) });
      expect(again.status).toBe(409);
      expect((await again.json()).error).toBe("This code was made before Sprouts changed how links work. Get a new code in the app, then try again.");
    } finally { delete process.env.LEASH_LIVE; }
  });
});
