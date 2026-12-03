import { createHash, randomBytes } from "node:crypto";
import { getRepo } from "@/db/repo";

const SEVEN_DAYS_MS = 7 * 86_400_000;
const MAX_TOKEN_LENGTH = 128;

/** SHA-256, hex: what the sessions table holds. The token itself lives only on the phone (R84). */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export type Session = { pubkey: string; tokenHash: string };

/**
 * A session for a Seeker that proved its key and its Genesis Token (R84): an opaque random token, valid seven days from now and
 * never extended by use, one live session per wallet per device (the device is the Genesis mint the sign-in proved).
 */
export async function issueSession(pubkey: string, device: string, now: Date = new Date()): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  // 12-03: a new sign-in on a device revokes that device's older session (putSession); this instance forgets the user's kept ones.
  await changingSessions(forgetUser(pubkey), async () => (await getRepo()).putSession({ tokenHash: hashToken(token), userPubkey: pubkey, device, expiresAt: new Date(now.getTime() + SEVEN_DAYS_MS) }));
  return token;
}

/**
 * 12-03 (Supabase egress, Kimi scope 2): a live session read is kept SESSION_MEMO_MS per instance, so a Home loop stops costing one
 * sessions GET per request (22k a day). Live sessions only: a miss, a revoked or an expired row is never kept. Expiry is checked
 * again on every hit. Sign-out clears this instance at once; another instance may still accept a revoked token for up to
 * SESSION_MEMO_MS (a known beta trade-off, like the per-instance rate limits).
 */
export { SESSION_MEMO_MS, SESSION_MEMO_MAX, clearSessionMemo } from "./session-memo";
import { SESSION_MEMO_MS, SESSION_MEMO_MAX, kept, epoch, changingSessions } from "./session-memo";
const forgetUser = (pubkey: string) => () => { for (const [k, v] of kept) if (v.userPubkey === pubkey) kept.delete(k); };

/** The Seeker behind a live token, or null: unknown, revoked, or past its seven days. */
export async function readSession(token: string, now: Date = new Date()): Promise<Session | null> {
  if (!token || token.length > MAX_TOKEN_LENGTH) return null;
  const tokenHash = hashToken(token);
  const hit = kept.get(tokenHash);
  if (hit && Date.now() - hit.at < SESSION_MEMO_MS) {
    if (hit.expiresAt.getTime() > now.getTime()) return { pubkey: hit.userPubkey, tokenHash };
    kept.delete(tokenHash);
    return null;
  }
  if (hit) kept.delete(tokenHash);
  const started = epoch.n;
  const s = await (await getRepo()).getSession(tokenHash);
  if (!s || s.revokedAt !== null || s.expiresAt.getTime() <= now.getTime()) return null;
  // A sign-out (or sign-in) on this instance while this read was in flight: answer from the row, but never keep it (security review 12-03).
  if (epoch.n !== started || epoch.pending > 0) return { pubkey: s.userPubkey, tokenHash };
  if (kept.size >= SESSION_MEMO_MAX) kept.delete(kept.keys().next().value as string);
  kept.set(tokenHash, { userPubkey: s.userPubkey, expiresAt: s.expiresAt, at: Date.now() });
  return { pubkey: s.userPubkey, tokenHash };
}

/** "Sign out": this session ends at once. */
export async function signOut(tokenHash: string): Promise<void> {
  await changingSessions(() => { kept.delete(tokenHash); }, async () => (await getRepo()).revokeSession(tokenHash));
}

/** "Sign out of all devices": every session of this Seeker ends at once. */
export async function signOutEverywhere(pubkey: string): Promise<void> {
  await changingSessions(forgetUser(pubkey), async () => (await getRepo()).revokeAllSessions(pubkey));
}
