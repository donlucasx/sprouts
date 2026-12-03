// 12-03: the per-instance session memo's state (session.ts readSession). No imports, so the test setup can clear it without loading the repo.
export const SESSION_MEMO_MS = 30_000;
export const SESSION_MEMO_MAX = 5_000;
export const kept = new Map<string, { userPubkey: string; expiresAt: Date; at: number }>();
/** Bumped by every sign-out, sign-out-everywhere and sign-in on this instance: a read that started before a bump never keeps its row. */
export const epoch = { n: 0, pending: 0 };
export function clearSessionMemo(): void { kept.clear(); epoch.n++; }   // never resets `pending`: a write in flight still counts (Kimi review M3)
/**
 * Runs a session write (sign-out, sign-out-everywhere, sign-in) so no read keeps a row it overlaps: the epoch moves and the user's
 * kept entries go before AND after the write, and while it is pending nothing is kept (security review 12-03, second pass).
 */
export async function changingSessions<T>(forget: () => void, write: () => Promise<T>): Promise<T> {
  epoch.pending++; epoch.n++; forget();
  try { return await write(); } finally { epoch.pending--; epoch.n++; forget(); }
}
