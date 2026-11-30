import { getAddressDecoder, getBase58Encoder, signature as toSignature, type Address } from "@solana/kit";
import { STAKE_DISCRIMINATOR } from "@/generated/staking/instructions/stake";
import { UNSTAKE_DISCRIMINATOR } from "@/generated/staking/instructions/unstake";
import { CANCEL_UNSTAKE_DISCRIMINATOR } from "@/generated/staking/instructions/cancelUnstake";
import { WITHDRAW_DISCRIMINATOR } from "@/generated/staking/instructions/withdraw";
import { SKR_STAKING_PROGRAM, STAKE_CONFIG } from "./constants";
import { rpc } from "./rpc";
import { userStakePda } from "./staking";
import { MAX_TX_VERSION } from "./verify-swap";

/**
 * 11-30 (Kimi stake-replay scope; owner "Ship now, source fix next" + "proceed"): the staking program's own record of every move. It emits
 * Anchor events by calling itself (emit_cpi): an inner instruction under SKRskr's program id whose data is the event-CPI tag, the event's
 * discriminator (IDL program/skr-staking-idl.json) and its borsh fields, with the exact shares and SKR at that moment. Events fire however
 * the instruction was reached (top level or another program's CPI), so the history replay reads these instead of guessing from snapshots.
 * Hardening (scope item 3): inner instructions only (a top-level instruction with the tag can be anyone's), and its invoker must be a
 * Stake / Unstake / CancelUnstake / Withdraw instruction of the same program that matches the event kind.
 */
export const EVENT_CPI_TAG = new Uint8Array([0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d]);
const EVENT = {
  Staked: new Uint8Array([11, 146, 45, 205, 230, 58, 213, 240]),
  Unstaked: new Uint8Array([27, 179, 156, 215, 47, 71, 195, 7]),
  UnstakeCancelled: new Uint8Array([102, 223, 189, 101, 201, 223, 180, 38]),
  Withdrawn: new Uint8Array([20, 89, 223, 198, 194, 124, 219, 13]),
} as const;
export type StakeEventKind = keyof typeof EVENT;
export const STAKE_EVENT_DISCRIMINATORS = EVENT;
/** Which instruction emits which event. */
const PARENT: Record<StakeEventKind, Uint8Array> = { Staked: STAKE_DISCRIMINATOR, Unstaked: UNSTAKE_DISCRIMINATOR, UnstakeCancelled: CANCEL_UNSTAKE_DISCRIMINATOR, Withdrawn: WITHDRAW_DISCRIMINATOR };

export type StakeEvent = {
  signature: string; ts: number; kind: StakeEventKind; userStake: string; stakeConfig: string; user: string;
  /** Staked: shares_minted; Unstaked: shares_unstaked; UnstakeCancelled: shares_restored; Withdrawn: 0. */
  shares: bigint;
  /** Staked: deposited_amount; Withdrawn: unstaking_amount; else 0. SKR raw (6 decimals). */
  amountRaw: bigint;
  /** share_price (1e9 scale) at that moment; Withdrawn: 0. */
  sharePrice: bigint;
};

const startsWith = (a: Uint8Array, b: Uint8Array, at = 0) => a.length >= at + b.length && b.every((x, i) => a[at + i] === x);
const addr = getAddressDecoder();
const u64 = (d: DataView, o: number) => d.getBigUint64(o, true);
const u128 = (d: DataView, o: number) => d.getBigUint64(o, true) + (d.getBigUint64(o + 8, true) << 64n);

/** Decodes one event instruction's bytes (tag + discriminator + fields); null when it is not one of the four. */
export function decodeStakeEvent(data: Uint8Array): Omit<StakeEvent, "signature" | "ts"> | null {
  if (!startsWith(data, EVENT_CPI_TAG)) return null;
  const kind = (Object.keys(EVENT) as StakeEventKind[]).find((k) => startsWith(data, EVENT[k], 8));
  if (!kind) return null;
  const f = data.slice(16);
  const need = { Staked: 160 + 8 + 32, Unstaked: 160 + 32 + 8, UnstakeCancelled: 160 + 32, Withdrawn: 96 + 8 }[kind];
  if (f.length < need) return null;
  const pk = (i: number) => String(addr.decode(f.slice(i * 32, i * 32 + 32)));
  const d = new DataView(f.buffer, f.byteOffset, f.byteLength);
  if (kind === "Withdrawn") return { kind, userStake: pk(0), stakeConfig: pk(1), user: pk(2), shares: 0n, amountRaw: u64(d, 96), sharePrice: 0n };
  // user_stake, stake_config, guardian_pool, user, guardian
  const base = { kind, userStake: pk(0), stakeConfig: pk(1), user: pk(3) };
  if (kind === "Staked") return { ...base, amountRaw: u64(d, 160), shares: u128(d, 168), sharePrice: u128(d, 184) };
  if (kind === "Unstaked") return { ...base, amountRaw: 0n, shares: u128(d, 160), sharePrice: u128(d, 176) };
  return { ...base, amountRaw: 0n, shares: u128(d, 160), sharePrice: u128(d, 176) };
}

/** A transaction as read with encoding "json": its keys (static then loaded), top-level and inner instructions with stack heights. */
export type RawStakeTx = {
  signature: string; ts: number; keys: string[];
  top: { programIdIndex: number; data: Uint8Array }[];
  inner: { index: number; instructions: { programIdIndex: number; data: Uint8Array; stackHeight: number | null }[] }[];
};

/**
 * The events of one transaction that belong to `user` on `userStake` under our stake config, each checked against its invoker. Null when
 * the transaction cannot be judged (an event without a stack height): the caller treats the read as unreadable, never as "no events".
 */
export function eventsOf(tx: RawStakeTx, user: string, userStake: string): StakeEvent[] | null {
  const out: StakeEvent[] = [];
  const prog = (i: number) => tx.keys[i];
  for (const group of tx.inner) {
    const top = tx.top[group.index];
    for (let j = 0; j < group.instructions.length; j++) {
      const ix = group.instructions[j];
      if (prog(ix.programIdIndex) !== SKR_STAKING_PROGRAM || !startsWith(ix.data, EVENT_CPI_TAG)) continue;
      if (ix.stackHeight === null) return null;
      const ev = decodeStakeEvent(ix.data);
      if (!ev) continue;
      // The invoker: the nearest earlier instruction one level up in this group, or the top-level instruction for height 2.
      let parent: { programIdIndex: number; data: Uint8Array } | undefined;
      for (let k = j - 1; k >= 0 && !parent; k--) if (group.instructions[k].stackHeight === ix.stackHeight - 1) parent = group.instructions[k];
      if (!parent && ix.stackHeight === 2) parent = top;
      if (!parent || prog(parent.programIdIndex) !== SKR_STAKING_PROGRAM || !startsWith(parent.data, PARENT[ev.kind])) continue;
      if (ev.user !== user || ev.userStake !== userStake || ev.stakeConfig !== STAKE_CONFIG) continue;
      out.push({ ...ev, signature: tx.signature, ts: tx.ts });
    }
  }
  return out;
}

type JsonTx = {
  transaction: { message: { accountKeys: string[]; instructions: { programIdIndex: number; data: string }[] } };
  meta: { err: unknown; loadedAddresses?: { writable: string[]; readonly: string[] }; innerInstructions?: { index: number; instructions: { programIdIndex: number; data: string; stackHeight?: number | null }[] }[] } | null;
};

/** Signatures per page; the reader reads newest-first back to the cursor (or the join), then replays oldest-first. */
const PAGE = 1000;
const MAX_PAGES = 20;

export type EventRead = { events: StakeEvent[]; cursor: { signature: string; ts: number } | null; txsRead: number; backlog: number };

/**
 * The user's events after the cursor (or, with none, after `genesisS`), oldest first, at most `maxTxs` transactions; the cursor returned is
 * the last transaction read (resume point), `backlog` how many newer ones are left for the next run. Null on any partial or failed read.
 */
export async function readStakeEvents(user: string, after: { cursor: string | null; cursorTs?: number | null; genesisS: number }, maxTxs: number): Promise<EventRead | null> {
  try {
    const pda = await userStakePda(user as Address);
    const sigs: { signature: string; ts: number }[] = [];
    let before: string | undefined;
    let complete = false;
    for (let i = 0; i < MAX_PAGES && !complete; i++) {
      const page = await rpc().getSignaturesForAddress(pda, {
        limit: PAGE, commitment: "finalized", ...(after.cursor ? { until: toSignature(after.cursor) } : {}), ...(before ? { before: toSignature(before) } : {}),
      }).send();
      for (const s of page) {
        if (s.err !== null) continue;
        if (s.blockTime === null) return null;
        const ts = Number(s.blockTime);
        if (!after.cursor && ts <= after.genesisS) continue;
        // Kimi code 7c: a cursor the RPC no longer knows makes `until` a no-op and returns the whole history, which would be added onto the
        // stored sums twice. Anything older than the cursor's own time means exactly that: unreadable, the state untouched.
        if (after.cursor && after.cursorTs != null && ts < after.cursorTs) return null;
        sigs.push({ signature: String(s.signature), ts });
      }
      const last = page.at(-1);
      if (page.length < PAGE || !last || (!after.cursor && last.blockTime !== null && Number(last.blockTime) <= after.genesisS)) complete = true;
      else before = String(last.signature);
    }
    if (!complete) return null;
    sigs.reverse();   // oldest first
    const take = sigs.slice(0, maxTxs);
    const b58 = getBase58Encoder();
    const bytes = (s: string) => new Uint8Array(b58.encode(s));
    const events: StakeEvent[] = [];
    for (const s of take) {
      // Version 1 transactions exist on mainnet (11-29, FGQD's swap); asking for at most 0 would fail the whole read on one.
      const t = (await rpc().getTransaction(toSignature(s.signature), { encoding: "json", maxSupportedTransactionVersion: MAX_TX_VERSION as 0, commitment: "finalized" }).send()) as unknown as JsonTx | null;
      if (!t?.meta) return null;
      const keys = [...t.transaction.message.accountKeys, ...(t.meta.loadedAddresses?.writable ?? []), ...(t.meta.loadedAddresses?.readonly ?? [])].map(String);
      const evs = eventsOf({
        signature: s.signature, ts: s.ts, keys,
        top: t.transaction.message.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, data: bytes(ix.data) })),
        inner: (t.meta.innerInstructions ?? []).map((g) => ({ index: g.index, instructions: g.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, data: bytes(ix.data), stackHeight: ix.stackHeight ?? null })) })),
      }, user, String(pda));
      if (evs === null) return null;
      events.push(...evs);
    }
    const lastTaken = take.at(-1);
    return { events, cursor: lastTaken ? { signature: lastTaken.signature, ts: lastTaken.ts } : null, txsRead: take.length, backlog: sigs.length - take.length };
  } catch (e) {
    console.error(`stake events of ${user} unreadable: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
