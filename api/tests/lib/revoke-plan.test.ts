import { describe, it, expect } from "vitest";
import { address, type Address } from "@solana/kit";
import { findSubscriptionAuthorityPda, getRevokeDelegationDiscriminatorBytes, getRevokeSubscriptionAuthorityDiscriminatorBytes, type Delegation } from "@solana/subscriptions";
import { buildRevokePlan, othersOnUsdcAuthority } from "@/lib/subscriptions";
import { USDC_MINT } from "@/lib/constants";

// S-JK67 (11-29): the user's Sprouts revoke closed the wallet's shared USDC subscription authority, which also ended another app's
// July allowance. Sprouts' revoke now ends only Sprouts' access unless no other app uses that authority. Kimi scope 11-29.
const wallet = address("9H7ChDC2o32wC8jcpVDjLGQhwyx1hmLW1fiCjsjUuzFm");
const ours = address("4wiD3N7FrBNJSmZUQDkGHM4CsvDrvyvx7G1FApLGEbJ1");
const other = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const otherMint = address("So11111111111111111111111111111111111111112");
const header = { discriminator: 0, version: 1, bump: 255, delegator: wallet, delegatee: other, payer: wallet, initId: 1n };
const recurring = (addr: Address, mint: Address, auth: Address, extra: Partial<{ expiryTs: bigint; amountPerPeriod: bigint }> = {}): Delegation =>
  ({ address: addr, kind: "recurring", data: { header, subscriptionAuthority: auth, mint, currentPeriodStartTs: 0n, periodLengthS: 86_400n, expiryTs: extra.expiryTs ?? 0n, amountPerPeriod: extra.amountPerPeriod ?? 1n, amountPulledInPeriod: 0n } }) as Delegation;
const fixed = (addr: Address, mint: Address, auth: Address): Delegation => ({ address: addr, kind: "fixed", data: { header, subscriptionAuthority: auth, mint, amount: 1n, expiryTs: 0n } }) as Delegation;
const sub = (addr: Address): Delegation => ({ address: addr, kind: "subscription", data: { header, terms: { amount: 1n, periodHours: 24n, createdAt: 0n }, amountPulledInPeriod: 0n, currentPeriodStartTs: 0n, expiresAtTs: 0n } }) as Delegation;
const ixKinds = (ixs: { data?: Uint8Array }[]) => ixs.map((ix) => { const b = ix.data![0]; return b === getRevokeDelegationDiscriminatorBytes()[0] ? "revokeDelegation" : b === getRevokeSubscriptionAuthorityDiscriminatorBytes()[0] ? "revokeAuthority" : `other:${b}`; });

describe("revoke ends only Sprouts' access (S-JK67)", async () => {
  const [usdcAuth] = await findSubscriptionAuthorityPda({ user: wallet, tokenMint: USDC_MINT });
  const otherAddr = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA") // stands in for another app's delegation account
  it("classifier: Sprouts' own never counts; another app's USDC delegation (by authority or by mint) counts; another mint on another authority does not", () => {
    expect(othersOnUsdcAuthority([recurring(ours, USDC_MINT, usdcAuth)], ours, usdcAuth)).toHaveLength(0);
    expect(othersOnUsdcAuthority([recurring(otherAddr, USDC_MINT, usdcAuth)], ours, usdcAuth)).toHaveLength(1);
    expect(othersOnUsdcAuthority([fixed(otherAddr, otherMint, usdcAuth)], ours, usdcAuth)).toHaveLength(1);
    expect(othersOnUsdcAuthority([fixed(otherAddr, USDC_MINT, other)], ours, usdcAuth)).toHaveLength(1);
    expect(othersOnUsdcAuthority([recurring(otherAddr, otherMint, other)], ours, usdcAuth)).toHaveLength(0);
  });
  it("classifier: expired or zero-limit delegations still count; a subscription (no mint in its terms) counts", () => {
    expect(othersOnUsdcAuthority([recurring(otherAddr, USDC_MINT, usdcAuth, { expiryTs: 1n, amountPerPeriod: 0n })], ours, usdcAuth)).toHaveLength(1);
    expect(othersOnUsdcAuthority([sub(otherAddr)], ours, usdcAuth)).toHaveLength(1);
  });
  it("Sprouts-only wallet: both instructions, as before (full cleanup)", async () => {
    const p = await buildRevokePlan({ delegator: wallet, delegationPda: ours, list: async () => [recurring(ours, USDC_MINT, usdcAuth)] });
    expect(p.authority).toBe("closed");
    expect(ixKinds(p.ixs as never)).toEqual(["revokeDelegation", "revokeAuthority"]);
  });
  it("another app on the same authority: only Sprouts' delegation is revoked", async () => {
    const p = await buildRevokePlan({ delegator: wallet, delegationPda: ours, list: async () => [recurring(ours, USDC_MINT, usdcAuth), recurring(otherAddr, USDC_MINT, usdcAuth)] });
    expect(p.authority).toBe("kept_for_others");
    expect(p.others).toBe(1);
    expect(ixKinds(p.ixs as never)).toEqual(["revokeDelegation"]);
    expect(p.ixs[0].accounts!.some((a) => a.address === ours)).toBe(true);
  });
  it("listing fails: only Sprouts' delegation is revoked (never cut another app off)", async () => {
    const p = await buildRevokePlan({ delegator: wallet, delegationPda: ours, list: async () => { throw new Error("rpc down"); } });
    expect(p.authority).toBe("kept_list_failed");
    expect(ixKinds(p.ixs as never)).toEqual(["revokeDelegation"]);
  });
});

describe("revoke also ends Sprouts' leftover delegations (11-29: 2 live wallets had an older leash delegation)", async () => {
  const [usdcAuth] = await findSubscriptionAuthorityPda({ user: wallet, tokenMint: USDC_MINT });
  const leash = address("SysvarRent111111111111111111111111111111111");
  const oldOurs = address("SysvarC1ock11111111111111111111111111111111");
  const otherApp = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  const withDelegatee = (d: Delegation, delegatee: Address): Delegation => ({ ...d, data: { ...d.data, header: { ...d.data.header, delegatee } } }) as Delegation;
  it("a leftover Sprouts delegation is revoked too and never keeps the authority", async () => {
    const p = await buildRevokePlan({ delegator: wallet, delegationPda: ours, sproutsDelegatees: [leash], list: async () => [recurring(ours, USDC_MINT, usdcAuth), withDelegatee(recurring(oldOurs, USDC_MINT, usdcAuth), leash)] });
    expect(p.authority).toBe("closed");
    expect(ixKinds(p.ixs as never)).toEqual(["revokeDelegation", "revokeDelegation", "revokeAuthority"]);
    expect(p.ixs[1].accounts!.some((a) => a.address === oldOurs)).toBe(true);
  });
  it("a leftover Sprouts delegation plus another app: both Sprouts delegations revoked, the authority kept", async () => {
    const p = await buildRevokePlan({ delegator: wallet, delegationPda: ours, sproutsDelegatees: [leash], list: async () => [recurring(ours, USDC_MINT, usdcAuth), withDelegatee(recurring(oldOurs, USDC_MINT, usdcAuth), leash), recurring(otherApp, USDC_MINT, usdcAuth)] });
    expect(p.authority).toBe("kept_for_others");
    expect(p.others).toBe(1);
    expect(ixKinds(p.ixs as never)).toEqual(["revokeDelegation", "revokeDelegation"]);
  });
});
