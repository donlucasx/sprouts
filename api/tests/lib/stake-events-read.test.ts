import { describe, it, expect, vi } from "vitest";

// 11-30 (Kimi stake-replay code 7c): a cursor the RPC no longer knows makes `until` a no-op; the whole history must not be re-added.
const { sigs } = vi.hoisted(() => ({ sigs: { page: [] as { signature: string; blockTime: bigint; err: null }[] } }));
vi.mock("@/lib/rpc", () => ({
  rpc: () => ({
    getSignaturesForAddress: () => ({ send: async () => sigs.page }),
    getTransaction: () => ({ send: async () => ({ transaction: { message: { accountKeys: [], instructions: [] } }, meta: { err: null, innerInstructions: [] } }) }),
  }),
}));
import { readStakeEvents } from "@/lib/stake-events";

const USER = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
/** Valid signature strings (64 bytes in base58). */
const SIG = (c: string) => `${"1".repeat(63)}${c}`;

describe("readStakeEvents and the cursor", () => {
  it("anything older than the cursor's own time (a pruned cursor): unreadable, never the whole history again", async () => {
    sigs.page = [{ signature: SIG("2"), blockTime: 200n, err: null }, { signature: SIG("3"), blockTime: 50n, err: null }];
    expect(await readStakeEvents(USER, { cursor: SIG("4"), cursorTs: 100, genesisS: 0 }, 10)).toBeNull();
  });
  it("only newer transactions after the cursor: read, cursor moves to the newest read", async () => {
    sigs.page = [{ signature: SIG("5"), blockTime: 300n, err: null }, { signature: SIG("6"), blockTime: 200n, err: null }];
    expect(await readStakeEvents(USER, { cursor: SIG("7"), cursorTs: 100, genesisS: 0 }, 10)).toMatchObject({ txsRead: 2, backlog: 0, cursor: { signature: SIG("5"), ts: 300 } });
  });
});
