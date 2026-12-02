import { describe, it, expect } from "vitest";
import { SupabaseRepo, CLAIM_CHUNK } from "@/db/supabase";

// 12-02 (Kimi discord-fixes scope, Fix A): 9qtj (915) and jporta (1004) unplanted swaps; one URL with every signature was refused.
function fakeClient(o: { taken?: Set<string>; failChunk?: number }) {
  const log: { op: string; n?: number; pid?: string }[] = [];
  let chunk = 0;
  const from = () => {
    const st: { op: string; sigs?: string[]; pid?: string } = { op: "" };
    const q: Record<string, unknown> = {};
    q.update = (v: { planting_id: string | null }) => { st.op = v.planting_id === null ? "release" : "claim"; st.pid = v.planting_id ?? undefined; return q; };
    q.in = (_c: string, sigs: string[]) => { st.sigs = sigs; return q; };
    q.is = () => q;
    q.eq = (_c: string, pid: string) => { st.pid = pid; log.push({ op: "release", pid }); return Promise.resolve({ error: null }); };
    q.select = () => {
      const n = chunk++;
      log.push({ op: "claim", n: st.sigs!.length });
      if (o.failChunk === n) return Promise.resolve({ data: null, error: { message: "Bad Request" } });
      return Promise.resolve({ data: st.sigs!.filter((s) => !o.taken?.has(s)).map((signature) => ({ signature })), error: null });
    };
    return q;
  };
  return { client: { from } as never, log };
}
const sigs = (n: number) => Array.from({ length: n }, (_, i) => `S${i}`);

describe("claimSwaps in chunks (12-02)", () => {
  it("915 signatures: ten requests of at most 100, the count summed", async () => {
    const { client, log } = fakeClient({});
    expect(await new SupabaseRepo(client).claimSwaps(sigs(915), "p1")).toBe(915);
    expect(CLAIM_CHUNK).toBe(100);
    expect(log.map((x) => x.n)).toEqual([100, 100, 100, 100, 100, 100, 100, 100, 100, 15]);
  });
  it("a swap claimed by another run shows as a lower count (the caller releases), no throw", async () => {
    const { client } = fakeClient({ taken: new Set(["S150"]) });
    expect(await new SupabaseRepo(client).claimSwaps(sigs(250), "p1")).toBe(249);
  });
  it("a chunk that fails releases what this call claimed, then throws", async () => {
    const { client, log } = fakeClient({ failChunk: 2 });
    await expect(new SupabaseRepo(client).claimSwaps(sigs(250), "p9")).rejects.toThrow("Bad Request");
    expect(log.filter((x) => x.op === "claim").length).toBe(3);
    expect(log.at(-1)).toEqual({ op: "release", pid: "p9" });
  });
  it("a first chunk that fails releases nothing (nothing was claimed) and throws", async () => {
    const { client, log } = fakeClient({ failChunk: 0 });
    await expect(new SupabaseRepo(client).claimSwaps(sigs(50), "p9")).rejects.toThrow("Bad Request");
    expect(log.some((x) => x.op === "release")).toBe(false);
  });
});
