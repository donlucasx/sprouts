import { t } from '@/i18n'
import { ApiError } from './api'
import { isBlockhashExpired } from './confirm-retry'
import { SignRefused } from './sign'
import { isSessionDropped, isWalletDeclined } from './wallet-errors'

/** 11-08 (his Saga note: "Still stuck?" and "What happened?" together were too much): help shows from the second failure on this screen. */
export const STILL_STUCK_AFTER = 2
export const showStillStuck = (failures: number): boolean => failures >= STILL_STUCK_AFTER
/**
 * 12-03 (his ruling "Ask on the first drop + data"): a wallet that closed (a drop or a decline) offers "What happened?" from the
 * FIRST failure. 265 users had a link drop 11-15..12-02 and 64% never tried again, so the second-failure rule meant almost nobody
 * was asked (5 answers). Other errors keep "Still stuck?" from the second failure (11-08).
 */
export const showWhatHappened = (failures: number): boolean => failures >= 1

/**
 * Copy C: what the link screen says when the phone's wallet ends a request without approving. Both wallets send a user's back gesture
 * as a drop (11-07), so a drop and a decline read alike. No automatic retry: Try again is the user's tap. `ask` offers "What happened?".
 * Other errors keep their own text (no title) and do not ask.
 */
export function linkErrorView(e: unknown): { title: string; body: string; ask: boolean } {
  // 11-26: a second expired approval (the app already asked once more): the app's own line, not the server's not-on-chain sentence
  if (isBlockhashExpired(e)) return { title: '', body: t('approval.expired'), ask: false }
  if (e instanceof ApiError || e instanceof SignRefused) return { title: '', body: e.message, ask: false }
  if (isSessionDropped(e) || isWalletDeclined(e)) {
    return { title: t('link.closed.title'), body: t('link.closed.body'), ask: true }
  }
  return { title: '', body: t('link.failed'), ask: false }
}
