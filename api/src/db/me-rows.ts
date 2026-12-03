import type { Repo } from "./repo";
import type * as T from "./types";
import { PAUSE_EVENT_KINDS } from "@/domain/pause-cause";
import { REMINDER_EVENT_KINDS } from "@/lib/reminder-facts";

/**
 * 12-03 (Supabase egress, Kimi scope 3): /api/me read ~20 tables one request at a time, ~4.7k times a day, and the free plan's
 * egress tracks the request count. `withMeRows` fetches this user's rows in ONE call (migration 0019 me_rows) and answers the
 * route's per-user reads from them, with the same filters, order and limits as the per-table reads. Anything it cannot answer
 * exactly goes to the real repo: another user, an event kind not fetched, a list that hit the cap, more than one open move (the
 * table read throws there), legs of a planting not in the bundle. A write through it, or a missing/old function, means every read
 * after that goes to the real repo too, so nothing is ever answered from rows older than a write.
 */
export const ME_EVENT_KINDS: readonly string[] = [...new Set<string>([
  "withdraw_skipped", ...PAUSE_EVENT_KINDS, "revoke_seen", ...REMINDER_EVENT_KINDS, "feedback_answer", "move_built",
])];
/** The longest list a per-user read asks for (withdrawals and withdraw_skipped events, 10,000); the call returns up to max + 1. */
export const ME_MAX = 10_000;
/** Method names that write: the first one used through the wrapper turns it off for the rest of the request. */
export const WRITES = /^(add|set|put|insert|update|upsert|transition|save|bump|claim|release|settle|store|clear|delete|revoke|take|bind|use|finish|cleanup|mark)/;

export async function withMeRows(base: Repo, userPubkey: string): Promise<Repo> {
  let b: T.MeRows | null = null;
  try { b = await base.meRows(userPubkey, ME_EVENT_KINDS, ME_MAX); } catch { b = null; }
  if (!b) return base;
  const rows = b;
  let dirty = false;
  const mine = (p: string) => !dirty && p === userPubkey;
  const complete = (list: unknown[]) => list.length <= rows.max;
  const plantingIds = new Set(rows.plantings.map((p) => p.id));

  const answers: Partial<Record<keyof Repo, (...args: never[]) => Promise<unknown>>> = {
    getUser: async (p: string) => (mine(p) ? rows.user : base.getUser(p)),
    // No row yet: the real read creates the defaults (a write), so the bundle is stale from here on (Kimi review M2).
    getRules: async (p: string) => { if (mine(p) && rows.rules) return rows.rules; if (p === userPubkey) dirty = true; return base.getRules(p); },
    findRules: async (p: string) => (mine(p) ? rows.rules : base.findRules(p)),
    listWalletsOf: async (p: string) => (mine(p) ? rows.wallets : base.listWalletsOf(p)),
    hasPlanted: async (p: string) => (mine(p) ? rows.hasPlanted : base.hasPlanted(p)),
    listConfirmedPlantings: async (p: string, limit?: number) =>
      mine(p) ? (limit === undefined ? rows.plantings : rows.plantings.slice(0, limit)) : base.listConfirmedPlantings(p, limit),
    listWithdrawals: async (p: string, limit: number) =>
      mine(p) && complete(rows.withdrawals) ? rows.withdrawals.slice(0, limit) : base.listWithdrawals(p, limit),
    pendingWithdrawal: async (p: string) =>
      mine(p) && complete(rows.withdrawals)
        ? rows.withdrawals.find((w) => w.withdrawSignature === null && w.cancelSignature === null && w.skippedAt === null) ?? null
        : base.pendingWithdrawal(p),
    listStakeAdjustments: async (p: string) => (mine(p) ? rows.adjustments : base.listStakeAdjustments(p)),
    listEvents: async (p: string, kinds: T.EventKind[], limit: number) =>
      mine(p) && complete(rows.events) && kinds.every((k) => rows.eventKinds.includes(k))
        ? rows.events.filter((e) => kinds.includes(e.kind)).slice(0, limit)
        : base.listEvents(p, kinds, limit),
    listMoveProposals: async (p: string, status: T.MoveStatus) =>
      mine(p) ? rows.moves.filter((m) => m.status === status) : base.listMoveProposals(p, status),
    openMoveProposal: async (p: string) => {
      const open = rows.moves.filter((m) => m.status === "open");
      return mine(p) && open.length <= 1 ? open[0] ?? null : base.openMoveProposal(p);
    },
    plantingLegsFor: async (ids: string[]) => {
      if (dirty || !ids.every((id) => plantingIds.has(id))) return base.plantingLegsFor(ids);
      const byId = new Map<string, T.PlantingLegRow[]>();
      for (const l of rows.legs) byId.set(l.plantingId, [...(byId.get(l.plantingId) ?? []), l]);
      return [...new Set(ids)].flatMap((id) => byId.get(id) ?? []);
    },
    listSwaps: async (p: string, limit: number) =>
      mine(p) && limit <= 1 ? (rows.newestSwap && limit === 1 ? [rows.newestSwap] : []) : base.listSwaps(p, limit),
  };

  return new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in answers) return answers[prop as keyof Repo];
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      if (typeof prop === "string" && WRITES.test(prop)) dirty = true;
      return v.bind(target);
    },
  });
}
