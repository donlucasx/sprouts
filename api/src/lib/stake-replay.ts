import type { Repo } from "@/db/repo";
import type { StakeReplayRow, UserRow } from "@/db/types";
import type { Position } from "./staking";
import type { EventRead } from "./stake-events";
import { DUST_SHARES } from "./reconcile";

/**
 * 11-30 (Kimi stake-replay scope; owner "Ship now, source fix next" + "proceed"): the source fix, SHADOW ONLY. The reconcile infers a
 * user's own wallet moves from one share-count snapshot a day; this replays the staking program's own events instead (lib/stake-events:
 * exact shares and SKR at that moment), per user from a cursor, and only COMPARES: the replayed share count with the chain (must be exact:
 * that proves the reader), and its own / Sprouts split with the ledger. Nothing is booked and nothing users see changes; the summary goes
 * in the reconcile run record. Flipping it to book is a separate ruling after clean days.
 */
export type ReplaySummary = {
  checked: number; exact: number; unreadable: number; backlog: number; needsSeed: number; notStarted: number; txs: number;
  /** Short keys; chain = position - replay (exact); own / sprouts = replay - ledger (beyond dust). At most MAX_LISTED. */
  mismatched: { user: string; chain: string; own: string; sprouts: string }[];
};
const MAX_LISTED = 50;
const short = (k: string) => `${k.slice(0, 4)}…${k.slice(-3)}`;

export type ReplayArgs = {
  repo: Repo; deadlineMs: number; concurrency: number; maxTxsPerUser: number; maxTxsPerRun: number;
  readEvents(user: string, after: { cursor: string | null; genesisS: number }, maxTxs: number): Promise<EventRead | null>;
  readPosition(user: string): Promise<Position>;
};

export async function shadowReplay(a: ReplayArgs): Promise<ReplaySummary> {
  const out: ReplaySummary = { checked: 0, exact: 0, unreadable: 0, backlog: 0, needsSeed: 0, notStarted: 0, txs: 0, mismatched: [] };
  const states = new Map((await a.repo.listStakeReplays()).map((r) => [r.userPubkey, r]));
  const queue = [...(await a.repo.listUsers())];
  let budget = a.maxTxsPerRun;
  const one = async (user: UserRow) => {
    const who = user.seedVaultPubkey;
    const was = states.get(who);
    if (was?.status === "needs_seed") { out.needsSeed++; return; }
    if (Date.now() >= a.deadlineMs || budget <= 0) { out.notStarted++; return; }
    const cap = Math.min(a.maxTxsPerUser, budget);
    budget -= cap;   // reserved now (workers run at once); what it did not use is given back below
    const read = await a.readEvents(who, { cursor: was?.cursorSignature ?? null, genesisS: Math.floor(user.createdAt.getTime() / 1000) }, cap).catch(() => null);
    if (!read) { budget += cap; out.unreadable++; return; }
    budget += cap - read.txsRead;
    if (!was && read.sameSecondAsGenesis) {
      // Scope item 4: an event in the same second as the join can be on either side of the joined snapshot; never guessed.
      await a.repo.putStakeReplay({ userPubkey: who, cursorSignature: null, cursorTs: null, replayShares: user.joinedShares, ownNetShares: 0n, sproutsNetShares: 0n, status: "needs_seed" });
      out.needsSeed++;
      return;
    }
    const [plantings, withdrawals, adjustments] = await Promise.all([a.repo.listConfirmedPlantings(who), a.repo.listWithdrawals(who, 10_000), a.repo.listStakeAdjustments(who)]);
    const sproutsSigs = new Set<string>([
      ...plantings.map((p) => p.signature),
      ...withdrawals.filter((w) => w.source === "sprouts").flatMap((w) => [w.unstakeSignature, w.cancelSignature]),
    ].filter((s): s is string => !!s));
    let replay = was?.replayShares ?? user.joinedShares;
    let own = was?.ownNetShares ?? 0n;
    let sprouts = was?.sproutsNetShares ?? 0n;
    for (const e of read.events) {
      const sign = e.kind === "Unstaked" ? -1n : e.kind === "Withdrawn" ? 0n : 1n;
      replay += sign * e.shares;
      if (sproutsSigs.has(e.signature)) sprouts += sign * e.shares;
      else own += sign * e.shares;
    }
    out.txs += read.txsRead;
    const next: Omit<StakeReplayRow, "updatedAt"> = { userPubkey: who, cursorSignature: read.cursor?.signature ?? was?.cursorSignature ?? null, cursorTs: read.cursor ? new Date(read.cursor.ts * 1000) : was?.cursorTs ?? null, replayShares: replay, ownNetShares: own, sproutsNetShares: sprouts, status: "ok" };
    await a.repo.putStakeReplay(next);
    if (read.backlog > 0) { out.backlog++; return; }
    const position = await a.readPosition(who).catch(() => null);
    if (!position) { out.unreadable++; return; }
    out.checked++;
    const chain = position.shares - replay;
    const ledgerOwn = adjustments.reduce((s, x) => s + x.sharesDelta, 0n);
    const ledgerSprouts = plantings.reduce((s, p) => s + (p.sharesMinted ?? 0n), 0n)
      - withdrawals.filter((w) => w.source === "sprouts" && w.cancelSignature === null).reduce((s, w) => s + (w.sharesUnstaked ?? 0n), 0n);
    const ownDiff = own - ledgerOwn;
    const sproutsDiff = sprouts - ledgerSprouts;
    const off = (d: bigint) => d <= -DUST_SHARES || d >= DUST_SHARES;
    if (chain === 0n) out.exact++;
    if (chain !== 0n || off(ownDiff) || off(sproutsDiff)) {
      if (out.mismatched.length < MAX_LISTED) out.mismatched.push({ user: short(who), chain: chain.toString(), own: ownDiff.toString(), sprouts: sproutsDiff.toString() });
    }
  };
  const workers = Array.from({ length: Math.max(1, a.concurrency) }, async () => {
    for (let u = queue.shift(); u !== undefined; u = queue.shift()) {
      try { await one(u); } catch (e) { out.unreadable++; console.error(`stake replay: ${u.seedVaultPubkey} failed: ${e instanceof Error ? e.message : String(e)}`); }
    }
  });
  await Promise.all(workers);
  return out;
}
