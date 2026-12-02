import { describe, it, expect } from "vitest";
import { ConfirmError, sendAndConfirmByPolling, CONFIRM_CAP_MS, type ConfirmDeps } from "@/lib/confirm";
import { generateKeyPairSigner, pipe, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners, blockhash as bh } from "@solana/kit";

// 11-24 (Kimi audit idea 1): confirmation by HTTP polling, never a websocket (8190004 left transactions unknown for a day).
async function tx(lastValidBlockHeight = 100n) {
  const payer = await generateKeyPairSigner();
  const m = pipe(createTransactionMessage({ version: 0 }), (x) => setTransactionMessageFeePayerSigner(payer, x),
    (x) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh("11111111111111111111111111111111"), lastValidBlockHeight }, x));
  return signTransactionMessageWithSigners(m) as unknown as Promise<Parameters<typeof sendAndConfirmByPolling>[0]>;
}
function deps(statuses: ({ err: unknown; confirmationStatus: string | null } | null)[], heights: bigint[] = [], over: Partial<ConfirmDeps> = {}) {
  let t = 0; const calls = { send: 0, status: 0, height: 0 };
  const d: ConfirmDeps = {
    send: async () => { calls.send++; },
    status: async () => statuses[Math.min(calls.status++, statuses.length - 1)],
    blockHeight: async () => heights[Math.min(calls.height++, Math.max(heights.length - 1, 0))] ?? 0n,
    sleep: async (ms) => { t += ms; },
    now: () => t,
    ...over,
  };
  return { d, calls };
}

describe("sendAndConfirmByPolling", () => {
  it("re-sends while unseen, stops once seen, and returns when the status reads confirmed", async () => {
    const { d, calls } = deps([null, { err: null, confirmationStatus: "processed" }, { err: null, confirmationStatus: "confirmed" }]);
    await expect(sendAndConfirmByPolling(await tx(), d)).resolves.toBeTypeOf("string");
    expect(calls.send).toBe(2);   // the send + one rebroadcast after the unseen poll; none once it is processed
    expect(calls.status).toBe(3);
  });
  it("12-02: every re-send is the same wire, flagged rebroadcast; the first send is not", async () => {
    const sent: { wire: string; opts?: { rebroadcast: boolean } }[] = [];
    const { d } = deps([null, null, { err: null, confirmationStatus: "confirmed" }], [], { send: async (wire, opts) => { sent.push({ wire, opts }); } });
    await sendAndConfirmByPolling(await tx(), d);
    expect(sent.length).toBe(3);
    expect(sent[0].opts).toBeUndefined();
    expect(sent.slice(1).every((s) => s.opts?.rebroadcast === true && s.wire === sent[0].wire)).toBe(true);
  });
  it("12-02: a refused re-send is logged, never thrown; the confirm goes on", async () => {
    let n = 0;
    const { d } = deps([null, null, { err: null, confirmationStatus: "confirmed" }], [], { send: async (_w, opts) => { n++; if (opts?.rebroadcast) throw new Error("Blockhash not found"); } });
    await expect(sendAndConfirmByPolling(await tx(), d)).resolves.toBeTypeOf("string");
    expect(n).toBe(3);
  });
  it("a refused preflight throws from the send, unchanged, and polls nothing", async () => {
    const pre = Object.assign(new Error("Solana error #-32002"), { context: { __code: -32002 } });
    const { d, calls } = deps([null], [], { send: async () => { throw pre; } });
    await expect(sendAndConfirmByPolling(await tx(), d)).rejects.toBe(pre);
    expect(calls.status).toBe(0);
  });
  it("landed with an error throws ConfirmError failed", async () => {
    const { d } = deps([{ err: { InstructionError: [0, { Custom: 6008 }] }, confirmationStatus: "confirmed" }]);
    await expect(sendAndConfirmByPolling(await tx(), d)).rejects.toMatchObject({ name: "ConfirmError", kind: "failed" });
  });
  it("expired: block height past lastValidBlockHeight and still unseen throws expired; seen on the last read returns", async () => {
    const a = deps([null], [101n]);
    const e = await sendAndConfirmByPolling(await tx(100n), a.d).catch((x) => x);
    expect(e).toBeInstanceOf(ConfirmError);
    expect((e as ConfirmError).kind).toBe("expired");
    expect(a.calls.status).toBe(4);   // 3 polls + the last read
    const b = deps([null, null, null, { err: null, confirmationStatus: "finalized" }], [101n]);
    await expect(sendAndConfirmByPolling(await tx(100n), b.d)).resolves.toBeTypeOf("string");
  });
  it("gives up as unconfirmed at the cap while the blockhash is still valid", async () => {
    const { d } = deps([null], [50n]);
    const e = await sendAndConfirmByPolling(await tx(100n), d).catch((x) => x);
    expect((e as ConfirmError).kind).toBe("unconfirmed");
    expect(CONFIRM_CAP_MS).toBe(90_000);
  });
});
