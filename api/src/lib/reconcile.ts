import type { Repo } from "@/db/repo";
import type { PlantingRow, StakeAdjustmentRow, UserRow, WithdrawalRow } from "@/db/types";
import type { Position } from "./staking";
import type { WalletUnstakeProof } from "./stake-proof";
import { sharesToRaw, potForUser } from "./pot";
import { closeSupersededWithdrawals, insertCooldownRow, openWithdrawalsOf, SUPERSEDED_SLACK_MS } from "./withdraw-run";

export type ReconcileChain = {
  readPosition(user: string): Promise<Position>;
  sharePrice(): Promise<bigint>;
  /** True once every signature given is finalized and succeeded; the real one waits up to `waitMs` for them. */
  finalized(signatures: string[], waitMs: number): Promise<boolean>;
  /** 11-30 (scope C): the user's own wallet Unstakes after `sinceS` with their Withdraws (lib/stake-proof); null = unreadable (defer). */
  walletUnstakes?(user: string, sinceS: number): Promise<WalletUnstakeProof[] | null>;
};

/** Share dust from share-price rounding on a stake; anything under this is not a stake or an unstake. */
export const DUST_SHARES = 10_000n;

/**
 * The position is read at `finalized`, which trails `confirmed` by seconds; Sprouts books its own plantings and picks at `confirmed`.
 * On 10-06 a read 4 s after a planting's stake missed its shares and, with an older cooldown open, booked them as a wallet unstake
 * (R499). So Sprouts' recent share moves must be finalized before the read; if they are not, the user waits for the next run.
 * The same cron that plants also reconciles, so the check is on finality, not on age: an age rule would never reconcile a user who
 * plants every day. Plantings and unstakes count as recent for RECENT_MS. A cancel has no time of its own (only the unstake's), and
 * it can land any time the cooldown stays open (48 h, longer while the crank fails), so every cancel of a pick from the last CANCEL_MS
 * is checked (round 2, R2-4) WITHOUT waiting: an unfinalized one defers the user to the next run, and one the RPC no longer returns
 * costs one call, not the 30 s wait, so it cannot eat the run's budget (round 3, R3-1).
 */
const RECENT_MS = 10 * 60_000;
const CANCEL_MS = 30 * 86_400_000;
/** The longest one user's finality check may wait. */
const FINALITY_WAIT_MS = 30_000;
/**
 * 0.1.13 Plant my SKR (Kimi code review #1): a user with an SKR planting marked or recorded in the last PLANT_RECENT_MS is deferred.
 * The stake confirm books its own put in (lib/plant-skr bookPlantedStake) inside its 45 s window; both sides check-then-write with no
 * lock, so a reconcile reading the same stake meanwhile could book it twice, and a double never heals (fewer shares than expected,
 * nothing unstaking: deferred for good). After the window the confirm has finished: its adjustment is in `expected`, and a stake that
 * landed after its confirm (mark only, nothing booked) is booked here as any wallet stake.
 */
export const PLANT_RECENT_MS = 15 * 60_000;

/** Every ledger fact the expected share count is built from; a change between the two reads means a move landed meanwhile. */
export function ledgerKey(plantings: PlantingRow[], withdrawals: WithdrawalRow[], adjustments: StakeAdjustmentRow[]): string {
  return JSON.stringify([
    plantings.map((p) => [p.id, String(p.sharesMinted)]),
    withdrawals.map((w) => [w.id, w.source, w.cancelSignature, String(w.sharesUnstaked)]),
    adjustments.map((x) => String(x.sharesDelta)),
  ]);
}

/**
 * The share count the ledger expects: the shares at join, plus each confirmed planting's minted shares, minus the shares Sprouts' own
 * picks burned (non-cancelled), plus every adjustment booked before. 0.1.13 (Plant my SKR, Kimi #2): the stake confirm books its own
 * adjustment with this same rule, so the next reconcile counts it here and finds nothing more to book.
 */
export function expectedShares(joinedShares: bigint, plantings: PlantingRow[], withdrawals: WithdrawalRow[], adjustments: StakeAdjustmentRow[]): bigint {
  const minted = plantings.reduce((s, p) => s + (p.sharesMinted ?? 0n), 0n);
  const burned = withdrawals.filter((w) => w.source === "sprouts" && w.cancelSignature === null).reduce((s, w) => s + (w.sharesUnstaked ?? 0n), 0n);
  const own = adjustments.reduce((s, x) => s + x.sharesDelta, 0n);
  return joinedShares + minted - burned + own;
}

/**
 * 11-14 (ops #6, fix E): a cooldown on chain that no open row covers (no open row at or after its start, less the slack) gets one
 * wallet row so the crank delivers it, e.g. an unstake and a restake from the wallet that netted to zero shares (3Jqt 11-12). The
 * user's superseded rows are closed first (fix B). A row the reconcile booked this run covers its own cooldown, so this adds nothing.
 */
async function coverCooldown(repo: Repo, user: string, position: Position): Promise<void> {
  if (position.unstakingRaw === 0n || position.unstakeTs === null) return;
  const chainMs = Number(position.unstakeTs) * 1000;
  const open = await openWithdrawalsOf(repo, user);
  if (open.some((w) => w.unstakeTs.getTime() + SUPERSEDED_SLACK_MS >= chainMs)) return;
  await closeSupersededWithdrawals(repo, user, position, open);
  await insertCooldownRow(repo, user, position);
  console.error(`reconcile: ${user} has ${position.unstakingRaw} unstaking with no open row; booked a wallet row for it`);
}

/**
 * Once a day (R61, [A16]): the position's share count changes only on a stake or an unstake, never on rewards. Expected shares =
 * the shares at join, plus the shares each confirmed planting minted, minus the shares Sprouts' own picks burned (non-cancelled),
 * plus every adjustment found before. More shares than expected is a stake the user made from the wallet (put in, not fruit);
 * fewer is an unstake from the wallet (a wallet-source withdrawal row: it shrinks the plant; the tax export leaves wallet rows out).
 * The difference is valued at today's share price, at most two days off the real price. A user with a confirmed planting whose
 * minted shares were never recorded is skipped and logged, never adjusted [A1]. When in doubt the user is deferred, never booked:
 * a `sent` planting (it may have landed, the ledger does not count it yet), a recent move not finalized, a ledger that moved
 * during the read, or no time left before `deadlineMs`.
 */
/**
 * 11-25 (support S-HJAK, his ruling "Longer + fair order"): the order users are reconciled in. Users the previous finished run deferred go
 * first (in their order), then everyone else in signup order. With no usable previous record (a killed run writes none, a failed one has
 * no `reconciled`), the signup order is rotated by the day so a run that runs out of time never starves the same newest users.
 */
/** Prime, so the start moves every day; with a user count that is a multiple of 97 the rotation stalls (accepted: deferred-first is the main path). */
export const RECONCILE_ROTATE_STRIDE = 97;
export function reconcileOrder<T extends { seedVaultPubkey: string }>(users: T[], previousDeferred: string[] | null, dayNumber: number): T[] {
  if (previousDeferred) {
    const byKey = new Map(users.map((u) => [u.seedVaultPubkey, u]));
    const first = previousDeferred.map((k) => byKey.get(k)).filter((u): u is T => u !== undefined);
    const firstSet = new Set(first.map((u) => u.seedVaultPubkey));
    return [...first, ...users.filter((u) => !firstSet.has(u.seedVaultPubkey))];
  }
  if (users.length === 0) return users;
  const offset = (((dayNumber * RECONCILE_ROTATE_STRIDE) % users.length) + users.length) % users.length;
  return [...users.slice(offset), ...users.slice(0, offset)];
}

/** The previous run's deferred users, only from a finished, successful record that carries them; else null (rotate instead). */
export function previousDeferred(run: { ok: boolean | null; finishedAt: Date | null; summary: unknown } | null): string[] | null {
  if (!run || run.ok !== true || run.finishedAt === null) return null;
  const d = (run.summary as { reconciled?: { deferred?: unknown } } | null)?.reconciled?.deferred;
  return Array.isArray(d) && d.every((k) => typeof k === "string") ? (d as string[]) : null;
}

/** 11-30 (scope B): users reconciled at once by the daily route; each user's own steps stay in order. */
export const RECONCILE_CONCURRENCY = 8;

export async function reconcileOwnStakes(a: { repo: Repo; chain: ReconcileChain; now: Date; deadlineMs?: number; previousDeferred?: string[] | null; concurrency?: number }): Promise<{ adjusted: string[]; skipped: string[]; deferred: string[]; healed?: string[] }> {
  const adjusted: string[] = [];
  const skipped: string[] = [];
  const deferred: string[] = [];
  const healed: string[] = [];
  const deadline = a.deadlineMs ?? Number.POSITIVE_INFINITY;
  const sharePrice = await a.chain.sharePrice();
  // Every `sent` planting, any age: one whose send threw may still have landed, and the next planting run settles it (R499 F2).
  // The bound is a day ahead of now, never a far-future sentinel: Postgres rejects a year past 9999 (round 2, R2-1).
  const unsettled = new Set((await a.repo.listSentPlantings(new Date(a.now.getTime() + 86_400_000))).map((p) => p.userPubkey));
  const plantSince = new Date(a.now.getTime() - PLANT_RECENT_MS);
  const planting = new Set((await Promise.all((["skr_plant_sent", "skr_planted"] as const).map((k) => a.repo.listEventsByKind(k, plantSince)))).flat().map((e) => e.userPubkey));
  // 11-30 (scope B): a pool of `concurrency` workers takes users in reconcileOrder; a user is still one sequential body (finality wait,
  // ledger double read, the writes), so its invariants hold; the deadline still stops STARTING users, never cuts one mid-write.
  const queue = reconcileOrder(await a.repo.listUsers(), a.previousDeferred ?? null, Math.floor(a.now.getTime() / 86_400_000));
  const one = async (user: (typeof queue)[number]): Promise<void> => {
    if (Date.now() >= deadline) {
      deferred.push(user.seedVaultPubkey);
      return;
    }
    try {
      if (planting.has(user.seedVaultPubkey)) {
        console.error(`reconcile: ${user.seedVaultPubkey} has an SKR planting from the last 15 minutes; deferred to the next run`);
        deferred.push(user.seedVaultPubkey);
        return;
      }
      if (unsettled.has(user.seedVaultPubkey)) {
        console.error(`reconcile: ${user.seedVaultPubkey} has a planting still marked sent; deferred to the next run`);
        deferred.push(user.seedVaultPubkey);
        return;
      }
      const ledger = async () => {
        const [plantings, withdrawals, adjustments] = await Promise.all([
          a.repo.listConfirmedPlantings(user.seedVaultPubkey), a.repo.listWithdrawals(user.seedVaultPubkey, 10_000), a.repo.listStakeAdjustments(user.seedVaultPubkey),
        ]);
        return { plantings, withdrawals, adjustments, key: ledgerKey(plantings, withdrawals, adjustments) };
      };
      const { plantings, withdrawals, adjustments, key } = await ledger();
      if (plantings.some((p) => p.sharesMinted === null)) {
        console.error(`reconcile: ${user.seedVaultPubkey} has a confirmed planting without minted shares; seed it (spikes/set-joined.ts) before this runs`);
        skipped.push(user.seedVaultPubkey);
        return;
      }
      const since = a.now.getTime() - RECENT_MS;
      const sprouts = withdrawals.filter((w) => w.source === "sprouts");
      const recent = [
        ...plantings.filter((p) => p.ts.getTime() > since).map((p) => p.signature),
        ...sprouts.filter((w) => w.unstakeTs.getTime() > since).map((w) => w.unstakeSignature),
      ];
      const cancels = sprouts.filter((w) => w.cancelSignature !== null && w.unstakeTs.getTime() > a.now.getTime() - CANCEL_MS).map((w) => w.cancelSignature as string);
      // A recent row without a signature cannot be proven finalized: wait for the next run.
      const waitMs = Math.max(0, Math.min(FINALITY_WAIT_MS, deadline - Date.now()));
      if ((recent.length > 0 && (recent.some((s) => s === null) || !(await a.chain.finalized(recent as string[], waitMs))))
        || (cancels.length > 0 && !(await a.chain.finalized(cancels, 0)))) {
        console.error(`reconcile: ${user.seedVaultPubkey} has Sprouts share moves not yet finalized; deferred to the next run`);
        deferred.push(user.seedVaultPubkey);
        return;
      }
      const position = await a.chain.readPosition(user.seedVaultPubkey);
      // A pick, cancel or planting booked while we waited or read would be counted on one side only (R499 F3).
      if ((await ledger()).key !== key) {
        console.error(`reconcile: ${user.seedVaultPubkey} ledger moved during the read; deferred to the next run`);
        deferred.push(user.seedVaultPubkey);
        return;
      }
      const expected = expectedShares(user.joinedShares, plantings, withdrawals, adjustments);
      const delta = position.shares - expected;
      if (delta > -DUST_SHARES && delta < DUST_SHARES) {
        await coverCooldown(a.repo, user.seedVaultPubkey, position);
        return;
      }
      if (delta < 0n && position.unstakingRaw === 0n) {
        // Fewer shares with nothing in the cooldown: a lagging read, or a cooldown already withdrawn between two runs. Not a fact to book
        // today (review I6) WITHOUT proof. 11-30 (scope C): the chain's own proof of a wallet unstake already withdrawn heals it.
        if (a.chain.walletUnstakes && (await healWithdrawnUnstakes({ repo: a.repo, chain: a.chain, user, position, delta, sharePrice, withdrawals, adjustments }))) {
          healed.push(user.seedVaultPubkey);
          adjusted.push(user.seedVaultPubkey);
          return;
        }
        console.error(`reconcile: ${user.seedVaultPubkey} shows ${-delta} fewer shares with nothing unstaking; deferred to the next run`);
        deferred.push(user.seedVaultPubkey);
        return;
      }
      const amountRaw = sharesToRaw(delta < 0n ? -delta : delta, sharePrice);
      await a.repo.addStakeAdjustment({ userPubkey: user.seedVaultPubkey, kind: delta > 0n ? "own_stake" : "own_unstake", sharesDelta: delta, amountRaw, sharePrice });
      if (delta < 0n) {
        // An unstake made from the wallet: a withdrawal row so the pot and Activity see it (the tax export leaves wallet rows out);
        // Sprouts' crank delivers it after the cooldown (withdraw is permissionless).
        // Fruit first, the rest principal, like any pick [A15]: earned as it stood BEFORE the unstake, which took `-delta` shares from the
        // position (review C1: the post-unstake position would book the fruit as principal and re-offer it).
        const earnedNow = (await potForUser(a.repo, user, { position: { ...position, shares: position.shares - delta }, sharePrice })).skrEarnedRaw;
        const principalRaw = amountRaw > earnedNow ? amountRaw - earnedNow : 0n;
        // 11-14 (ops #6, fix B): the chain has one cooldown slot, so the user's open rows older than this cooldown are dead: closed first.
        await closeSupersededWithdrawals(a.repo, user.seedVaultPubkey, position);
        await a.repo.insertWithdrawal({ userPubkey: user.seedVaultPubkey, asset: "SKR", source: "wallet", unstakeSignature: null, sharesUnstaked: -delta, amountRaw, principalRaw });
      }
      await coverCooldown(a.repo, user.seedVaultPubkey, position);
      adjusted.push(user.seedVaultPubkey);
    } catch (e) {
      console.error(`reconcile: ${user.seedVaultPubkey} skipped: ${e instanceof Error ? e.message : String(e)}`);
      skipped.push(user.seedVaultPubkey);
    }
  };
  const workers = Array.from({ length: Math.max(1, a.concurrency ?? 1) }, async () => {
    for (let u = queue.shift(); u !== undefined; u = queue.shift()) await one(u);
  });
  await Promise.all(workers);
  return { adjusted, skipped, deferred, ...(healed.length ? { healed } : {}) };
}

/**
 * 11-30 (Kimi share-gap scope C, his ruling "Build it now"): "fewer shares, nothing unstaking" healed only on proof. The user-stake
 * account's history AFTER the user's last booked wallet unstake (or join) is read (every Unstake before a cooldown-path booking is
 * inside the delta that booking took, and the joined snapshot holds everything before the join); every Unstake the USER signed, not cancelled, and
 * followed by their Withdraw, that no withdrawal row already carries (by its unstake signature), is booked exactly as the cooldown path
 * books a wallet unstake (an own_unstake adjustment for its exact shares from the instruction, a wallet withdrawal row fruit first), and
 * the row is closed with the user's Withdraw. Only when those unstakes explain the whole drop: what is left over must be within dust or
 * MORE shares (the user's own later stakes, booked as own_stake like any). An Unstake not yet withdrawn, an unreadable history, or a
 * drop the proof does not cover: nothing is booked, the user stays deferred (never a phantom unstake booked on absence of evidence).
 * Re-runs book nothing twice: each row carries its Unstake's signature (unique, 0009), and that signature is skipped next time.
 */
async function healWithdrawnUnstakes(a: {
  repo: Repo; chain: ReconcileChain; user: UserRow; position: Position; delta: bigint; sharePrice: bigint; withdrawals: WithdrawalRow[]; adjustments: StakeAdjustmentRow[];
}): Promise<boolean> {
  const who = a.user.seedVaultPubkey;
  const lastWalletUnstakeMs = Math.max(
    a.user.createdAt.getTime(),
    ...a.adjustments.filter((x) => x.kind === "own_unstake").map((x) => x.ts.getTime()),
    ...a.withdrawals.filter((w) => w.source === "wallet").map((w) => w.unstakeTs.getTime()),
  );
  const proofs = await a.chain.walletUnstakes!(who, Math.floor(lastWalletUnstakeMs / 1000));
  if (!proofs) return false;
  const known = new Set(a.withdrawals.map((w) => w.unstakeSignature).filter((s): s is string => s !== null));
  const candidates = proofs.filter((p) => !known.has(p.unstakeSignature) && p.ts * 1000 > lastWalletUnstakeMs);
  if (candidates.length === 0 || candidates.some((p) => p.withdrawSignature === null)) return false;
  const unstaked = candidates.reduce((s, p) => s + p.shares, 0n);
  const rest = a.delta + unstaked;
  if (rest <= -DUST_SHARES) return false;   // the proof does not cover the whole drop
  const laterStakes = rest >= DUST_SHARES ? rest : 0n;
  let remaining = unstaked;
  for (const p of [...candidates].sort((x, y) => x.ts - y.ts)) {
    const amountRaw = sharesToRaw(p.shares, a.sharePrice);
    // Fruit first [A15], earned as it stood before this unstake: today's shares less the later own stakes, plus this and later unstakes.
    const before = { ...a.position, shares: a.position.shares - laterStakes + remaining };
    const earnedNow = (await potForUser(a.repo, a.user, { position: before, sharePrice: a.sharePrice })).skrEarnedRaw;
    const principalRaw = amountRaw > earnedNow ? amountRaw - earnedNow : 0n;
    // The row first (insert-once on the signature), then the adjustment: a crash between them leaves a known row and an unexplained
    // drop, which defers (logged), never a second booking.
    const row = await a.repo.insertWithdrawal({ userPubkey: who, asset: "SKR", source: "wallet", unstakeSignature: p.unstakeSignature, sharesUnstaked: p.shares, amountRaw, principalRaw, unstakeTs: new Date(p.ts * 1000) });
    await a.repo.setWithdrawalDone(row.id, p.withdrawSignature!, p.withdrawnRaw ?? amountRaw);
    await a.repo.addStakeAdjustment({ userPubkey: who, kind: "own_unstake", sharesDelta: -p.shares, amountRaw, sharePrice: a.sharePrice });
    remaining -= p.shares;
  }
  if (laterStakes > 0n) {
    await a.repo.addStakeAdjustment({ userPubkey: who, kind: "own_stake", sharesDelta: laterStakes, amountRaw: sharesToRaw(laterStakes, a.sharePrice), sharePrice: a.sharePrice });
  }
  console.error(`reconcile: ${who} healed ${candidates.length} wallet unstake(s) already withdrawn (${unstaked} shares, proof ${candidates.map((p) => p.unstakeSignature.slice(0, 8)).join(",")})${laterStakes > 0n ? ` and ${laterStakes} shares of own stakes` : ""}`);
  return true;
}
