'use no memo' // 11-27: this file's lines are read in the current language at render; the React Compiler would cache them (i18n/useLang)
import { CODE_LIFE_MS } from '@/components/RelinkCard'
import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { View } from 'react-native'
import { router } from 'expo-router'
import { useMobileWallet } from '@wallet-ui/react-native-kit'
import { Screen } from '@/components/Screen'
import { Button } from '@/components/Button'
import { Card } from '@/components/Card'
import { ThemedText } from '@/components/ThemedText'
import { api, ApiError, type MeUsdcResponse } from '@/lib/api'
import { makeSigner } from '@/lib/sign'
import { linkErrorView, showStillStuck, showWhatHappened } from '@/lib/link-error'
import { QuestionCard } from '@/components/QuestionCard'
import { useInvalidateMe, useMe } from '@/lib/me'
import { newlyLinked } from '@/lib/newly-linked'
import { confirmWithRetries, LINK_NOT_ON_CHAIN, signAndConfirmRebuildingOnce } from '@/lib/confirm-retry'
import { useSession } from '@/lib/session'
import { reportLinkFailure, type LinkFailure, type LinkStep } from '@/lib/link-report'
import { CAN_KEYS, CANT_KEYS, LINK_STEP_KEYS, linkApprovalPath, phoneSolNote, phoneUsdcNote, setupAccountsOf, setupLine } from '@/lib/safety-copy'
import { TopUpButton } from '@/components/TopUp'
import { ME_USDC_SETUP, meUsdcSetupKey, TOPUP, TOPUP_DEFAULT_CENTS } from '@/lib/topup'
import { useSolUsd } from '@/lib/sol-usd'
import { FONT, spacing } from '@/theme'
import { ApprovalStep } from '@/components/ApprovalStep'
import { t } from '@/i18n'
import { useLang } from '@/i18n/useLang'

/**
 * Confirms the link; when the delegation is late on chain the same code is confirmed again (no new signature, no new code), so a late
 * approval never leaves a stray delegation behind a fresh one (review I7). The retry loop lives in confirm-retry.ts (T9 shares it).
 * 11-01 (Kimi MED, user-d.skr: one tap, five 409s, no approval ever on chain): every attempt re-posts the SAME signed approval, as
 * the re-link card already does (relink.ts). A first send the network lost is sent again; one that landed is simply already processed.
 */
function confirmLink(code: string, wallet: string, signedTransaction: string) {
  return confirmWithRetries(() => api('/api/link/confirm', { method: 'POST', body: { code, wallet, signedTransaction } }), {
    notOnChainYet: LINK_NOT_ON_CHAIN,
  })
}

/** The error under the button that caused it, and (11-01, support draft v1 screen 5) help right there, with the topic picked. */
function LinkError({ error, title, help = true }: { error: string; title?: string; help?: boolean }) {
  return (
    <>
      {title ? <ThemedText variant="heading" tone="error">{title}</ThemedText> : null}
      <ThemedText tone="error">{error}</ThemedText>
      {help ? <Button title={t('link.stuck')} kind="quiet" onPress={() => router.push('/support?topic=link')} style={{ alignSelf: 'flex-start' }} /> : null}
    </>
  )
}

/** One marked line of the can / can't card: a check for what Sprouts can do, a cross for what it can't. */
function Mark({ ok, text }: { ok: boolean; text: string }) {
  return (
    <View style={{ flexDirection: 'row', gap: spacing.sm }}>
      <ThemedText tone={ok ? 'accentText' : 'error'} style={{ width: 18 }}>
        {ok ? '\u2713' : '\u2715'}
      </ThemedText>
      <ThemedText style={{ flex: 1 }}>{text}</ThemedText>
    </View>
  )
}

export default function Connect() {
  useLang()
  const { session } = useSession()
  const { signTransaction } = useMobileWallet()
  const invalidate = useInvalidateMe()
  const [code, setCode] = useState<string | null>(null)
  const codeAt = useRef(0)   // 12-02: when the code was made, so the poll and the code stop when it expires (as RelinkCard)
  const [approving, setApproving] = useState(false)
  // 0.1.13 step 3: Approve (and Try again) show the approval step; only its "Continue to wallet" opens the wallet
  const [confirming, setConfirming] = useState(false)
  // 10-28: after the wallet signs, the link is still being checked on chain; the caption says so instead of "Waiting for your wallet"
  const [signed, setSigned] = useState(false)
  // 11-26 (Kimi scope 2 B): the first approval expired before it reached the network; the wallet is being asked once more
  const [again, setAgain] = useState(false)
  const [coding, setCoding] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Copy C: the phone-link error's title, and whether "What happened?" is offered; the question shows at most once per screen visit.
  const [errorTitle, setErrorTitle] = useState('')
  const [canAsk, setCanAsk] = useState(false)
  const [asking, setAsking] = useState(false)
  const [asked, setAsked] = useState(false)
  // 11-08: failures of this phone's link on this screen visit; help shows from the second (showStillStuck)
  const [failures, setFailures] = useState(0)
  // 11-08 (his note: the keyboard covered the What happened? box): the card's bottom in the scroll, where the keyboard stops
  const askBottom = useRef<number | null>(null)
  // 11-02 (his device note: the error sat at the page's foot, "Still stuck" out of sight): which card the error belongs under
  const [errorFrom, setErrorFrom] = useState<'phone' | 'code'>('phone')
  const [toppedUp, setToppedUp] = useState(false)
  const { data: me, refetch } = useMe()
  const [before, setBefore] = useState<string[]>([])
  // Derived, not stored: the wallet that appeared since this code was made.
  const linked = code && me ? newlyLinked(before, me.wallets) : null
  // This phone's wallet's USDC, read only, for a note that never blocks the approval; a failed read (or an API without the route)
  // is no note: the "before you link" point says it anyway.
  // Task 17b (ruling 26): this read also asks for the setup count (?setup=1), since Link a wallet shows its line; the top-up below
  // shares this cache key, so it adds no second read here.
  const { data: usdc } = useQuery({
    queryKey: meUsdcSetupKey(session?.pubkey),
    queryFn: () => api<MeUsdcResponse>(ME_USDC_SETUP),
    enabled: !!session,
    retry: false,
    staleTime: 30_000,
  })
  const usdcNote = phoneUsdcNote(usdc?.usdcRaw, me?.rules.plantThresholdCents ?? 200)
  const solNote = phoneSolNote(usdc?.solLamports)
  // The count shown IS the bound: the same number goes to the approval request and to the sign check (design 6).
  const setupCount = setupAccountsOf(usdc?.setupAccounts)
  const solUsd = useSolUsd(setupCount > 0)
  const setupNote = setupLine(setupCount, solUsd)

  // While a code is on screen, look for the wallet the web page links (the Saga, 2026-09-29: the app never noticed).
  useEffect(() => {
    if (!code || linked) return
    // 12-02 (app-wide audit): stop at the code's 15 minutes; before, a phone left here polled every 4 s for good
    const t = setInterval(() => {
      if (Date.now() - codeAt.current > CODE_LIFE_MS) setCode(null)
      else void refetch()
    }, 4_000)
    return () => clearInterval(t)
  }, [code, linked, refetch])
  // 10-28 (his note): a wallet linked from the web page sends the app back to the garden too, with the same notice
  useEffect(() => {
    if (linked) router.replace({ pathname: '/home', params: { linked: linked.pubkey } })
  }, [linked])

  /** This phone's wallet is the trading wallet: the Seed Vault key approves the delegation for itself. */
  async function linkThisPhone() {
    if (!session) return
    setApproving(true)
    setSigned(false)
    setAgain(false)
    setError(null)
    setErrorTitle('')
    setCanAsk(false)
    setAsking(false)
    let step: LinkStep = 'new'
    try {
      const { code } = await api<{ code: string }>('/api/link/new', { method: 'POST', body: {} })
      step = 'approval'
      // The count on screen at the tap: 0 asks exactly what 0.1.12 asked (no setup param) and signs exactly what it signed.
      const setupMax = setupCount
      // 11-26 (Kimi scope 2 B): an approval whose blockhash expired before it reached the network (409 blockhash_expired) can never
      // land, so the same code's approval is fetched again (fresh blockhash, same delegation) and the wallet asked ONCE more.
      await signAndConfirmRebuildingOnce({
        build: async () => {
          step = 'approval'
          return api<{ transaction: string; cap: number }>(linkApprovalPath(code, session.pubkey, setupMax))
        },
        sign: (t) => {
          step = 'sign'
          return makeSigner(signTransaction, setupMax > 0 ? { kind: 'link', user: session.pubkey, setupMax } : { kind: 'link', user: session.pubkey })(t.transaction)
        },
        onSigned: () => setSigned(true),
        confirm: (signedTx) => {
          step = 'confirm'
          return confirmLink(code, session.pubkey, signedTx)
        },
        onRebuild: () => {
          setSigned(false)
          setAgain(true)
        },
      })
      await invalidate()
      // 10-28 (his note): back to the garden, where a notice says the wallet linked until he taps OK
      router.replace({ pathname: '/home', params: { linked: session.pubkey } })
    } catch (e) {
      setErrorFrom('phone')
      setFailures((n) => n + 1)
      const view = linkErrorView(e)
      setErrorTitle(view.title)
      setCanAsk(view.ask)
      setError(view.body)
      // 10-31: where it stopped, for the drop-offs the server cannot see (a wallet closed or cancelled before signing)
      reportLinkFailure((body: LinkFailure) => api('/api/link/report', { method: 'POST', body }), step, e, session.pubkey)
      setConfirming(false)
    } finally {
      setApproving(false)
    }
  }

  async function codeForAnotherWallet() {
    setCoding(true)
    setError(null)
    try {
      setBefore((me?.wallets ?? []).filter((w) => w.status !== 'revoked').map((w) => w.pubkey))
      const made = (await api<{ code: string }>('/api/link/new', { method: 'POST', body: {} })).code
      codeAt.current = Date.now()
      setCode(made)
    } catch (e) {
      setErrorFrom('code')
      setError(e instanceof ApiError ? e.message : t('link.code.failed'))
    } finally {
      setCoding(false)
    }
  }

  return (
    <Screen back title={t('link.title')} keyboard keyboardAnchor={() => askBottom.current}>
      {/* 11-25 (his ruling): how it works, in three steps, before anything else */}
      <View style={{ gap: spacing.xs }}>
        {LINK_STEP_KEYS.map((k, i) => (
          <ThemedText key={k}>{`${i + 1}. ${t(k)}`}</ThemedText>
        ))}
      </View>
      <ThemedText variant="heading">{t('link.safety.heading')}</ThemedText>
      <Card>
        {CAN_KEYS.map((k) => <Mark key={k} ok text={t(k)} />)}
        {CANT_KEYS.map((k) => <Mark key={k} ok={false} text={t(k)} />)}
      </Card>
      <View onLayout={(e) => (askBottom.current = e.nativeEvent.layout.y + e.nativeEvent.layout.height)}>
      <Card>
        <ThemedText variant="heading">{t('link.phone.title')}</ThemedText>
        {usdcNote ? (
          <ThemedText tone="attention" style={{ fontSize: 14, lineHeight: 20 }}>
            {usdcNote}
          </ThemedText>
        ) : null}
        {/* 10-22: the note's own fix, one tap; it stays mounted after a top-up so its confirmation shows once the note has gone */}
        {session && (usdcNote || toppedUp) ? (
          <TopUpButton compact user={session.pubkey} cents={TOPUP_DEFAULT_CENTS} done={TOPUP.doneLink} onDone={() => setToppedUp(true)} offers={usdc?.topUpCents ?? null} sources={usdc?.topUpSources ?? null} />
        ) : null}
        {/* 0.1.10: no SOL for the rent and fee is said before the approval, not after it fails */}
        {solNote ? (
          <ThemedText tone="attention" style={{ fontSize: 14, lineHeight: 20 }}>
            {solNote}
          </ThemedText>
        ) : null}
        {/* Task 17b: the one-time setup of this wallet's coin accounts, paid from its SOL, said before the wallet asks */}
        {setupNote ? (
          <ThemedText variant="caption" tone="secondary">
            {setupNote}
          </ThemedText>
        ) : null}
        {/* 11-25 (his ruling): the link fee, said before the wallet asks */}
        {/* Kimi round 2 #6: shown above Approve and above the approval step's Continue to wallet alike */}
        <ThemedText variant="caption" tone="secondary">
          {t('link.fees')}
        </ThemedText>
        {confirming ? (
          <ApprovalStep busy={approving} onContinue={linkThisPhone} onBack={() => setConfirming(false)} />
        ) : (
          <Button title={t('link.approve')} loading={approving} onPress={() => setConfirming(true)} />
        )}
        {approving ? (
          <ThemedText variant="caption" tone="secondary">
            {signed ? t('link.finishing') : again ? t('approval.expired') : t('wallet.waiting')}
          </ThemedText>
        ) : null}
        {error && errorFrom === 'phone' ? (
          <>
            {/* 11-08 (his Saga note): one help line, from the second failure. A wallet that closed opens What happened? in place
                (with Message us inside), from the FIRST failure since 12-03 (his ruling); any other error keeps "Still stuck? Message us". */}
            <LinkError error={error} title={errorTitle} help={!canAsk && showStillStuck(failures)} />
            {canAsk && !confirming ? <Button title={t('home.tryAgain')} loading={approving} onPress={() => setConfirming(true)} style={{ alignSelf: 'flex-start' }} /> : null}
            {canAsk && showWhatHappened(failures) && !asked ? (
              <Button title={t('link.stuck.ask')} kind="quiet" onPress={() => { setAsking(true); setAsked(true) }} style={{ alignSelf: 'flex-start' }} />
            ) : null}
            {asking ? <QuestionCard question="link_failed" onDone={() => setAsking(false)} /> : null}
          </>
        ) : null}
      </Card>
      </View>
      <Card>
        <ThemedText variant="heading">{t('link.other.title')}</ThemedText>
        <ThemedText tone="secondary" style={{ fontSize: 14, lineHeight: 20 }}>
          {t('link.other.line')}
        </ThemedText>
        {code ? (
          <View style={{ gap: spacing.sm }}>
            <ThemedText variant="display" numeric style={{ fontFamily: FONT.displayBold, letterSpacing: 6 }}>
              {code}
            </ThemedText>
            <ThemedText tone="secondary">{t('link.code.steps')}</ThemedText>
            <Button title={t('link.code.new')} kind="quiet" loading={coding} onPress={codeForAnotherWallet} />
          </View>
        ) : (
          <Button title={t('link.code.get')} kind="quiet" loading={coding} onPress={codeForAnotherWallet} />
        )}
        {error && errorFrom === 'code' ? <LinkError error={error} /> : null}
      </Card>
    </Screen>
  )
}
