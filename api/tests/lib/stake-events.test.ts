import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { getAddressEncoder, type Address } from "@solana/kit";
import { decodeStakeEvent, eventsOf, EVENT_CPI_TAG, STAKE_EVENT_DISCRIMINATORS, type RawStakeTx, type StakeEventKind } from "@/lib/stake-events";
import { SKR_STAKING_PROGRAM, STAKE_CONFIG } from "@/lib/constants";
import { STAKE_DISCRIMINATOR } from "@/generated/staking/instructions/stake";
import { UNSTAKE_DISCRIMINATOR } from "@/generated/staking/instructions/unstake";
import { CANCEL_UNSTAKE_DISCRIMINATOR } from "@/generated/staking/instructions/cancelUnstake";
import { WITHDRAW_DISCRIMINATOR } from "@/generated/staking/instructions/withdraw";

// 11-30 (Kimi stake-replay scope, tests a-d, g-h): the staking program's events, decoded from inner instructions only.
const enc = getAddressEncoder();
const A = (n: number) => `${"1".repeat(31)}${"23456789ABCDEFGH"[n]}` as Address;   // distinct valid base58 addresses
const USER = A(1), PDA = A(2), OTHER = A(3), OTHER_PDA = A(4), POOL = A(5), GUARD = A(6), HOSTILE = "Hosti1e1111111111111111111111111111111111111";
const u64 = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };
const u128 = (v: bigint) => { const b = new Uint8Array(16); const d = new DataView(b.buffer); d.setBigUint64(0, v & ((1n << 64n) - 1n), true); d.setBigUint64(8, v >> 64n, true); return b; };
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const pk = (a: Address) => new Uint8Array(enc.encode(a));
function ev(kind: StakeEventKind, o: { user?: Address; pda?: Address; config?: Address; shares?: bigint; amount?: bigint; price?: bigint } = {}) {
  const head = cat(EVENT_CPI_TAG, STAKE_EVENT_DISCRIMINATORS[kind]);
  const five = cat(pk(o.pda ?? PDA), pk(o.config ?? (STAKE_CONFIG as Address)), pk(POOL), pk(o.user ?? USER), pk(GUARD));
  if (kind === "Staked") return cat(head, five, u64(o.amount ?? 0n), u128(o.shares ?? 0n), u128(o.price ?? 0n));
  if (kind === "Unstaked") return cat(head, five, u128(o.shares ?? 0n), u128(o.price ?? 0n), u64(0n));
  if (kind === "UnstakeCancelled") return cat(head, five, u128(o.shares ?? 0n), u128(o.price ?? 0n));
  return cat(head, pk(o.pda ?? PDA), pk(o.config ?? (STAKE_CONFIG as Address)), pk(o.user ?? USER), u64(o.amount ?? 0n));
}
const PARENT = { Staked: STAKE_DISCRIMINATOR, Unstaked: UNSTAKE_DISCRIMINATOR, UnstakeCancelled: CANCEL_UNSTAKE_DISCRIMINATOR, Withdrawn: WITHDRAW_DISCRIMINATOR };
// keys: 0 SKR program, 1 another program
const KEYS = [SKR_STAKING_PROGRAM, HOSTILE];
/** One transaction: the instruction (top level, or via another program when `cpi`) and its event at the right depth. */
function tx(kind: StakeEventKind, o: Parameters<typeof ev>[1] & { cpi?: boolean } = {}): RawStakeTx {
  const parentData = cat(PARENT[kind], u128(0n));
  if (o.cpi) return { signature: "S", ts: 1, keys: KEYS, top: [{ programIdIndex: 1, data: new Uint8Array([9]) }], inner: [{ index: 0, instructions: [{ programIdIndex: 0, data: parentData, stackHeight: 2 }, { programIdIndex: 0, data: ev(kind, o), stackHeight: 3 }] }] };
  return { signature: "S", ts: 1, keys: KEYS, top: [{ programIdIndex: 0, data: parentData }], inner: [{ index: 0, instructions: [{ programIdIndex: 0, data: ev(kind, o), stackHeight: 2 }] }] };
}

describe("stake events", () => {
  it("b: the event-CPI tag and the four discriminators are the IDL's", () => {
    const idl = JSON.parse(readFileSync(new URL("../../program/skr-staking-idl.json", import.meta.url), "utf8")) as { events: { name: string; discriminator: number[] }[] };
    for (const k of Object.keys(STAKE_EVENT_DISCRIMINATORS) as StakeEventKind[]) expect([...STAKE_EVENT_DISCRIMINATORS[k]]).toEqual(idl.events.find((e) => e.name === k)!.discriminator);
    expect([...EVENT_CPI_TAG]).toEqual([0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d]);
  });

  it("a: decodes each event's exact fields (u128 shares above 2^64 too)", () => {
    expect(decodeStakeEvent(ev("Staked", { amount: 3_000_000n, shares: 2_548_660n, price: 1_177_107_738n }))).toMatchObject({ kind: "Staked", user: USER, userStake: PDA, amountRaw: 3_000_000n, shares: 2_548_660n, sharePrice: 1_177_107_738n });
    expect(decodeStakeEvent(ev("Unstaked", { shares: (1n << 70n) + 5n, price: 7n }))).toMatchObject({ kind: "Unstaked", shares: (1n << 70n) + 5n, sharePrice: 7n });
    expect(decodeStakeEvent(ev("UnstakeCancelled", { shares: 42n }))).toMatchObject({ kind: "UnstakeCancelled", shares: 42n });
    expect(decodeStakeEvent(ev("Withdrawn", { amount: 12_000_000_000n }))).toMatchObject({ kind: "Withdrawn", shares: 0n, amountRaw: 12_000_000_000n, user: USER });
    expect(decodeStakeEvent(new Uint8Array(40))).toBeNull();
  });

  it("a: an Unstake reached through another program's CPI is read (event at depth 3 under the program's own instruction)", () => {
    expect(eventsOf(tx("Unstaked", { shares: 10n, cpi: true }), USER, PDA)).toMatchObject([{ kind: "Unstaked", shares: 10n }]);
    expect(eventsOf(tx("Staked", { shares: 4n }), USER, PDA)).toMatchObject([{ kind: "Staked", shares: 4n }]);
  });

  it("c: another user's event (or another user-stake account, or another stake config) in the same transaction is not this user's", () => {
    expect(eventsOf(tx("Staked", { user: OTHER }), USER, PDA)).toEqual([]);
    expect(eventsOf(tx("Staked", { pda: OTHER_PDA }), USER, PDA)).toEqual([]);
    expect(eventsOf(tx("Staked", { config: OTHER }), USER, PDA)).toEqual([]);
  });

  it("h: a top-level instruction carrying the tag, an event whose invoker is not the matching instruction, or under another program: ignored", () => {
    const topLevel: RawStakeTx = { signature: "S", ts: 1, keys: KEYS, top: [{ programIdIndex: 0, data: ev("Staked", { shares: 9n }) }], inner: [] };
    expect(eventsOf(topLevel, USER, PDA)).toEqual([]);
    const wrongParent = tx("Staked", { shares: 9n }); wrongParent.top[0].data = cat(UNSTAKE_DISCRIMINATOR, u128(0n));
    expect(eventsOf(wrongParent, USER, PDA)).toEqual([]);
    const hostileParent: RawStakeTx = { signature: "S", ts: 1, keys: KEYS, top: [{ programIdIndex: 1, data: cat(STAKE_DISCRIMINATOR) }], inner: [{ index: 0, instructions: [{ programIdIndex: 0, data: ev("Staked", { shares: 9n }), stackHeight: 2 }] }] };
    expect(eventsOf(hostileParent, USER, PDA)).toEqual([]);
    // a deep event (depth 3) with no invoker one level up is never credited to the top-level instruction
    const orphan = tx("Staked", { shares: 9n }); orphan.inner[0].instructions[0].stackHeight = 3;
    expect(eventsOf(orphan, USER, PDA)).toEqual([]);
    const underHostile = tx("Staked", { shares: 9n }); underHostile.inner[0].instructions[0].programIdIndex = 1;
    expect(eventsOf(underHostile, USER, PDA)).toEqual([]);
  });

  it("an event without a stack height cannot be judged: the whole read is unreadable (null), never 'no events'", () => {
    const t = tx("Staked", { shares: 1n }); t.inner[0].instructions[0].stackHeight = null;
    expect(eventsOf(t, USER, PDA)).toBeNull();
  });
});
