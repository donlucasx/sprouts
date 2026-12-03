import { describe, it, expect, beforeEach } from "vitest";
import { MemoryRepo } from "@/db/memory";
import { setRepoForTests } from "@/db/repo";
import { issueSession, readSession, signOut, signOutEverywhere } from "@/lib/session";

const DAY_MS = 86_400_000;

describe("sessions (R84: opaque token, hashed at rest, seven days fixed, one per wallet per device)", () => {
  let repo: MemoryRepo;
  beforeEach(async () => {
    repo = new MemoryRepo();
    setRepoForTests(repo);
    await repo.upsertUser({ seedVaultPubkey: "PUBKEY1", sgtMint: "DEV1", skrName: null });
  });

  it("issue then read returns the pubkey; the token is random and never stored as is", async () => {
    const token = await issueSession("PUBKEY1", "DEV1");
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(await readSession(token)).toMatchObject({ pubkey: "PUBKEY1" });
    expect(repo.sessions.has(token)).toBe(false);
    expect((await issueSession("PUBKEY1", "DEV1")) === token).toBe(false);
  });

  it("a tampered or unknown token reads null", async () => {
    const token = await issueSession("PUBKEY1", "DEV1");
    expect(await readSession(token.slice(0, -2) + "xx")).toBeNull();
    expect(await readSession("not-a-token")).toBeNull();
    expect(await readSession("")).toBeNull();
  });

  it("expires seven days after sign-in, never extended by use", async () => {
    const at = new Date("2026-09-28T12:00:00Z");
    const token = await issueSession("PUBKEY1", "DEV1", at);
    expect(await readSession(token, new Date(at.getTime() + 7 * DAY_MS - 1000))).not.toBeNull();
    expect(await readSession(token, new Date(at.getTime() + 7 * DAY_MS))).toBeNull();
  });

  it("sign-out revokes this session at once", async () => {
    const token = await issueSession("PUBKEY1", "DEV1");
    const s = await readSession(token);
    await signOut(s!.tokenHash);
    expect(await readSession(token)).toBeNull();
  });

  it("a new sign-in on the same device replaces the old session; another device keeps its own", async () => {
    const first = await issueSession("PUBKEY1", "DEV1");
    const other = await issueSession("PUBKEY1", "DEV2");
    const second = await issueSession("PUBKEY1", "DEV1");
    expect(await readSession(first)).toBeNull();
    expect(await readSession(second)).not.toBeNull();
    expect(await readSession(other)).not.toBeNull();
  });

  it("sign out everywhere ends every device's session", async () => {
    const a = await issueSession("PUBKEY1", "DEV1");
    const b = await issueSession("PUBKEY1", "DEV2");
    await signOutEverywhere("PUBKEY1");
    expect(await readSession(a)).toBeNull();
    expect(await readSession(b)).toBeNull();
  });
});

// 12-03 (Supabase egress, Kimi scope 2): a live session is kept SESSION_MEMO_MS per instance.
describe("the session memo", () => {
  let repo: MemoryRepo;
  beforeEach(async () => {
    repo = new MemoryRepo();
    setRepoForTests(repo);
    await repo.upsertUser({ seedVaultPubkey: "PUBKEY1", sgtMint: "DEV1", skrName: null });
  });

  it("a second read inside the window costs no session read", async () => {
    const token = await issueSession("PUBKEY1", "DEV1");
    let reads = 0;
    const real = repo.getSession.bind(repo);
    repo.getSession = async (h: string) => { reads++; return real(h); };
    expect((await readSession(token))?.pubkey).toBe("PUBKEY1");
    expect((await readSession(token))?.pubkey).toBe("PUBKEY1");
    expect(reads).toBe(1);
  });

  it("sign-out and sign-out-everywhere end the session on this instance at once", async () => {
    const a = await issueSession("PUBKEY1", "DEV1");
    const b = await issueSession("PUBKEY1", "DEV2");
    const sa = await readSession(a);
    await readSession(b);
    await signOut(sa!.tokenHash);
    expect(await readSession(a)).toBeNull();
    expect((await readSession(b))?.pubkey).toBe("PUBKEY1");
    await signOutEverywhere("PUBKEY1");
    expect(await readSession(b)).toBeNull();
  });

  it("a session that expires inside the window is not served from the memo", async () => {
    const token = await issueSession("PUBKEY1", "DEV1");
    expect(await readSession(token)).not.toBeNull();
    expect(await readSession(token, new Date(Date.now() + 8 * DAY_MS))).toBeNull();
  });

  it("a miss is never kept: a row that appears is read next time", async () => {
    let reads = 0;
    const real = repo.getSession.bind(repo);
    repo.getSession = async (h: string) => { reads++; return real(h); };
    expect(await readSession("unknown-token")).toBeNull();
    expect(await readSession("unknown-token")).toBeNull();
    expect(reads).toBe(2);
  });
});

describe("the session memo and a sign-out during a read (security review 12-03)", () => {
  it("a read in flight when the user signs out never keeps the session", async () => {
    const repo = new MemoryRepo();
    setRepoForTests(repo);
    await repo.upsertUser({ seedVaultPubkey: "PUBKEY1", sgtMint: "DEV1", skrName: null });
    const token = await issueSession("PUBKEY1", "DEV1");
    const real = repo.getSession.bind(repo);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    repo.getSession = async (h: string) => { const row = await real(h); await gate; return row; };
    const inflight = readSession(token);
    await signOutEverywhere("PUBKEY1");
    release();
    await inflight;
    repo.getSession = real;
    expect(await readSession(token)).toBeNull();
  });
});

describe("the session memo while a sign-out is still writing (security review 12-03, second pass)", () => {
  it("a read that starts after sign-out begins but before the revoke lands is not kept", async () => {
    const repo = new MemoryRepo();
    setRepoForTests(repo);
    await repo.upsertUser({ seedVaultPubkey: "PUBKEY1", sgtMint: "DEV1", skrName: null });
    const token = await issueSession("PUBKEY1", "DEV1");
    const realRevoke = repo.revokeAllSessions.bind(repo);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    repo.revokeAllSessions = async (p: string) => { await gate; return realRevoke(p); };
    const out = signOutEverywhere("PUBKEY1");
    expect((await readSession(token))?.pubkey).toBe("PUBKEY1");   // the row is still live in the database
    release();
    await out;
    expect(await readSession(token)).toBeNull();
  });
});

describe("the session memo's pending count survives a clear (Kimi review M3)", () => {
  it("clearSessionMemo during a write leaves the write counted: nothing kept until it ends", async () => {
    const { clearSessionMemo, epoch, changingSessions } = await import("@/lib/session-memo");
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const w = changingSessions(() => {}, () => gate);
    clearSessionMemo();
    expect(epoch.pending).toBe(1);
    release();
    await w;
    expect(epoch.pending).toBe(0);
  });
});
