// 12-03: the per-instance session memo's state (session.ts readSession). No imports, so the test setup can clear it without loading the repo.
export const SESSION_MEMO_MS = 30_000;
export const SESSION_MEMO_MAX = 5_000;
export const kept = new Map<string, { userPubkey: string; expiresAt: Date; at: number }>();
/** Bumped by every sign-out, sign-out-everywhere and sign-in on this instance: a read that started before a bump never keeps its row. */
export const epoch = { n: 0 };
export function clearSessionMemo(): void { kept.clear(); epoch.n++; }
