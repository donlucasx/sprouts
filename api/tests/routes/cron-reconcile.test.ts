import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { MemoryRepo } from "@/db/memory";
import { setRepoForTests } from "@/db/repo";
import { dayOf } from "@/domain/day";

vi.mock("@/lib/rpc", () => ({ rpc: () => ({}) }));
vi.mock("@/lib/staking", () => ({ readPosition: vi.fn(), sharePrice: vi.fn(async () => 1_146_000_000n) }));
const { alertMock } = vi.hoisted(() => ({ alertMock: vi.fn(async (_a: unknown) => {}) }));
vi.mock("@/lib/founder-alert", async (orig) => ({ ...(await orig<object>()), alertFounder: alertMock }));
vi.mock("@/lib/helius-credits", () => ({ flushHeliusCredits: vi.fn(async () => {}) }));
vi.mock("@/lib/stake-proof", () => ({ readWalletUnstakes: vi.fn(async () => []) }));
const { replayMock } = vi.hoisted(() => ({ replayMock: vi.fn(async (_a: unknown) => ({ checked: 1, exact: 1, unreadable: 0, backlog: 0, needsSeed: 0, notStarted: 0, txs: 2, mismatched: [] })) }));
vi.mock("@/lib/stake-replay", () => ({ shadowReplay: replayMock }));
vi.mock("@/lib/stake-events", () => ({ readStakeEvents: vi.fn() }));
vi.mock("@/lib/reconcile", async (orig) => ({
  ...(await orig<typeof import("@/lib/reconcile")>()),
  reconcileOwnStakes: vi.fn(async () => ({ adjusted: ["A"], skipped: [], deferred: ["D1"], healed: ["A"] })),
}));

import { GET } from "@/app/api/cron/reconcile/route";
import { reconcileOwnStakes, RECONCILE_CONCURRENCY } from "@/lib/reconcile";
import { readWalletUnstakes } from "@/lib/stake-proof";

const SECRET = "cron-secret-for-tests";
const get = () => GET(new Request("http://x/api/cron/reconcile", { headers: { authorization: `Bearer ${SECRET}` } }));
type Args = { deadlineMs: number; previousDeferred: string[] | null; concurrency?: number; chain: { walletUnstakes?: unknown } };

beforeAll(() => { process.env.CRON_SECRET = SECRET; });

describe("11-30 (Kimi share-gap scope B): /api/cron/reconcile", () => {
  let repo: MemoryRepo;
  beforeEach(() => {
    repo = new MemoryRepo();
    setRepoForTests(repo);
    vi.mocked(reconcileOwnStakes).mockClear();
    alertMock.mockClear();
  });

  it("refuses without the bearer", async () => {
    expect((await GET(new Request("http://x/api/cron/reconcile"))).status).toBe(401);
  });

  it("reconciles with the pool, the proof reader and a 700 s start deadline, and writes its own record (summary.reconciled)", async () => {
    const before = Date.now();
    const res = await get();
    expect(res.status).toBe(200);
    const a = vi.mocked(reconcileOwnStakes).mock.calls.at(-1)![0] as unknown as Args;
    expect(a.concurrency).toBe(RECONCILE_CONCURRENCY);
    expect(a.chain.walletUnstakes).toBe(readWalletUnstakes);
    expect(a.deadlineMs - before).toBeGreaterThanOrEqual(699_000);
    expect(a.deadlineMs - before).toBeLessThanOrEqual(701_000);
    const rec = repo.reconcileRuns.get(dayOf(new Date()))!;
    expect(rec.ok).toBe(true);
    expect((rec.summary as { reconciled: { deferred: string[]; healed: string[] } }).reconciled).toEqual({ adjusted: ["A"], skipped: [], deferred: ["D1"], healed: ["A"] });
    expect(repo.cronRuns.size).toBe(0);   // never the plant run's table (the Daily-job light reads it)
  });

  it("11-30 (stake-replay scope 2): the shadow replay runs after the reconcile, with its own 680 s start deadline, and is recorded", async () => {
    const order: string[] = [];
    vi.mocked(reconcileOwnStakes).mockImplementationOnce(async () => { order.push("reconcile"); return { adjusted: [], skipped: [], deferred: [] }; });
    replayMock.mockImplementationOnce(async (_a: unknown) => { order.push("replay"); return { checked: 3, exact: 3, unreadable: 0, backlog: 0, needsSeed: 0, notStarted: 0, txs: 5, mismatched: [] }; });
    const before = Date.now();
    await get();
    expect(order).toEqual(["reconcile", "replay"]);
    const a = replayMock.mock.calls.at(-1)![0] as { deadlineMs: number };
    expect(a.deadlineMs - before).toBeGreaterThanOrEqual(679_000);
    expect(a.deadlineMs - before).toBeLessThanOrEqual(681_000);
    expect((repo.reconcileRuns.get(dayOf(new Date()))!.summary as { replay: { exact: number } }).replay.exact).toBe(3);
  });

  it("a failed shadow replay is recorded as null and never fails the reconcile", async () => {
    replayMock.mockRejectedValueOnce(new Error("no table"));
    const res = await get();
    expect(res.status).toBe(200);
    const rec = repo.reconcileRuns.get(dayOf(new Date()))!;
    expect(rec.ok).toBe(true);
    expect((rec.summary as { replay: unknown }).replay).toBeNull();
  });

  it("yesterday's deferred users go first: from its own record, else from the plant run's (where it ran until 11-30)", async () => {
    const y = new Date(Date.now() - 86_400_000);
    await repo.claimCronRun(dayOf(y), y, new Date(0));
    await repo.finishCronRun(dayOf(y), true, { reconciled: { adjusted: [], skipped: [], deferred: ["plant1"] } }, new Date(y.getTime() + 60_000), y);
    await get();
    expect((vi.mocked(reconcileOwnStakes).mock.calls.at(-1)![0] as unknown as Args).previousDeferred).toEqual(["plant1"]);

    repo.reconcileRuns.clear();
    await repo.claimReconcileRun(dayOf(y), y, new Date(0));
    await repo.finishReconcileRun(dayOf(y), true, { reconciled: { adjusted: [], skipped: [], deferred: ["own1", "own2"] } }, new Date(y.getTime() + 60_000), y);
    await get();
    expect((vi.mocked(reconcileOwnStakes).mock.calls.at(-1)![0] as unknown as Args).previousDeferred).toEqual(["own1", "own2"]);
  });

  it("a second trigger while a run is going answers 409 and reconciles nothing", async () => {
    await repo.claimReconcileRun(dayOf(new Date()), new Date(), new Date(0));
    expect((await get()).status).toBe(409);
    expect(reconcileOwnStakes).not.toHaveBeenCalled();
  });

  it("a failed reconcile: 500 with the reason, a failed record, and a founder alert", async () => {
    vi.mocked(reconcileOwnStakes).mockRejectedValueOnce(new Error("rpc down"));
    const res = await get();
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain("rpc down");
    expect(repo.reconcileRuns.get(dayOf(new Date()))!.ok).toBe(false);
    expect(alertMock).toHaveBeenCalledTimes(1);
  });
});
