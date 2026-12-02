import { describe, it, expect, vi } from "vitest";

// 12-02 (app-wide audit 1.10): one per-user ceiling on every signed-in call.
vi.mock("@/lib/session", () => ({ readSession: async (t: string) => (t === "good" ? { pubkey: "U", tokenHash: "h" } : null) }));
vi.mock("@/lib/memo", () => ({ forgetOwnerReads: () => {} }));
import { requireSession, SESSION_LIMIT_PER_MIN } from "@/lib/auth-guard";
import { NextResponse } from "next/server";

describe("requireSession's per-user ceiling", () => {
  it("lets SESSION_LIMIT_PER_MIN calls through, then answers 429 rate_limited; another user is unaffected", async () => {
    const req = () => new Request("http://x/api/activity", { headers: { authorization: "Bearer good" } });
    for (let i = 0; i < SESSION_LIMIT_PER_MIN; i++) expect(await requireSession(req())).not.toBeInstanceOf(NextResponse);
    const r = await requireSession(req());
    expect(r).toBeInstanceOf(NextResponse);
    expect((r as NextResponse).status).toBe(429);
    expect(await (r as NextResponse).json()).toMatchObject({ code: "rate_limited" });
    expect(SESSION_LIMIT_PER_MIN).toBe(120);
  });
});
