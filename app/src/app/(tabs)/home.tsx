'use no memo' // 11-27: this file's lines are read in the current language at render; the React Compiler would cache them (i18n/useLang)
import { useCallback, useEffect, useMemo, useState } from 'react'
import { AppState, View, Pressable, RefreshControl, Image, useWindowDimensions } from 'react-native'
import { Link, Redirect, router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { MaterialCommunityIcons } from '@expo/vector-icons'
import { useMe, useInvalidateMe, toGardenInput } from '@/lib/me'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { activityQuery } from '@/lib/activity-query'
import { avgDailyRoundupCents, lowUsdcLine } from '@/lib/usdc-runway'
import { writeLastAvg } from '@/lib/usdc-watch'
import { recordWatering, wateredPlantsFor } from '@/lib/last-watering'
import { readZeroMarks } from '@/lib/zero-marks'
import { plantLabel } from '@/lib/plant-label'
import { plantCard } from '@/lib/plant-card'
import { api } from '@/lib/api'
import { buildScene } from '@/model/garden'
import { ASSET_OF_PLANT, revealFrom, stagesFor, type Stages } from '@/model/garden2'
import { readSeenStages, writeSeenStages } from '@/lib/garden2-seen'
import { useSplashLifted } from '@/lib/splash-state'
import { Garden2, garden2Bleeds } from '@/garden2/Garden2'
import { FRUITING, GARDEN2 } from '@/garden2/flag'
import { withDevBud, type DevBud } from '@/lib/dev-bud'
import { frameFor, skyAbove, valuePull } from '@/model/layout'
import { packScene } from '@/model/spread'
import { plantLayouts } from '@/model/scene-to-layout'
import { watcherLine } from '@/model/watcher'
import { Garden } from '@/garden/Garden'
import { COIN_LOGO } from '@/lib/coin-icons'
import { coinFullName } from '@/lib/coin-names'
import type { LendingPosition, MeResponse, MeUsdcResponse, PreviewResponse } from '@/lib/api'
import { earnedLabel } from '@/lib/coin-sheet'
import { CoinSheet } from '@/components/CoinSheet'
import { Screen } from '@/components/Screen'
import { Card } from '@/components/Card'
import { Button } from '@/components/Button'
import { ThemedText } from '@/components/ThemedText'
import { MarkedTitle } from '@/components/Lockup'
import { WatcherLine } from '@/components/WatcherLine'
import { NextPlanting, roomUnderBar } from '@/components/NextPlanting'
import { canSlot } from '@/model/can'
import { nextPlantingFor } from '@/lib/next-planting'
import { RelinkCard } from '@/components/RelinkCard'
import { QuestionCard } from '@/components/QuestionCard'
import { cardsFor, countHomeVisit, dismiss, homeVisits, readDismissed } from '@/lib/feedback'
import { TopUpButton } from '@/components/TopUp'
import { BambooFrame } from '@/garden2/BambooFrame'
import { ME_USDC_WITH_SOURCES, TOPUP, TOPUP_DEFAULT_CENTS, postLinkUsdc, topUpOffer } from '@/lib/topup'
import { MoveCard } from '@/components/MoveCard'
import { homeTermsSummary, termsNeeded } from '@/lib/terms'
import { arrivalParts, formatSkr } from '@/lib/format'
import { useSession } from '@/lib/session'
import { linkedTitle } from '@/lib/safety-copy'
import { gardenTotals, pauseState, pausedOnlyForNoUsdc, stoppedNotice, showLinkPrompt, previewLine, usdcNotice, coinRows, valueBlock, walletsLine, lastPlantingLine, staleLine, type CoinRow } from '@/lib/me-state'
import { FONT, radius, spacing, TARGET, useTheme } from '@/theme'
import { homeCoinRows, showPlantMarker } from '@/lib/plant-skr'
import { SeedMark } from '@/components/Mark'
import { t } from '@/i18n'
import { useLang } from '@/i18n/useLang'
/** Canvas px of extra sky above the plants inside the dark-mode bamboo frame (10-27, his note: "more negative space above the plants"). */
const FRAMED_SKY = 110

/** R562: each row of Home's coin list leads with the coin's official round logo (lib/coin-icons), Phantom style. */


/** R199: the Last planting row's hit slop at its bottom and sides; the row is TARGET minus this tall, so its touch target is 48 dp.
 * No slop at its top: that edge meets the garden's row, where the can's touch box ends, and a later sibling's slop would win there. */
const RECEIPT_SLOP = spacing.sm

/** Dev only (the dev menu's split switch, R568): each lending position shown as two halves, one at each venue, so the grouped row can
 * be seen on a device with one real position. Nothing is sent anywhere. */
/** R587: how far a plant card may hang below the garden, over the saved line (Garden2 cardOverflow). */
const CARD_OVERFLOW = 120

/** 0.1.13: a coin row's spoken label, one whole line per case (earned known or not, the Plant my SKR marker or not). */
function coinA11y(name: string, amount: string, earned: string | null, marker: boolean): string {
  const m = t('plant.marker')
  if (earned !== null) return marker ? t('home.coin.a11y.earnedMarker', { name, amount, earned, marker: m }) : t('home.coin.a11y.earned', { name, amount, earned })
  return marker ? t('home.coin.a11y.marker', { name, amount, marker: m }) : t('home.coin.a11y', { name, amount })
}

/** 0.1.13: the basket card's line, whole: arriving today, or the day and hour it arrives. */
function basketLine(amount: string, readyAt: string, now: Date): string {
  const a = arrivalParts(readyAt, now)
  return a.today ? t('home.basket.today', { amount }) : t('home.basket.arrives', { amount, when: a.when })
}

function devSplitLending(me: MeResponse): MeResponse {
  const other = { kamino_klend: 'jupiter_lend', jupiter_lend: 'kamino_klend' } as const
  const half = (p: LendingPosition): LendingPosition[] => {
    const u = BigInt(p.underlyingRaw), a = u / 2n
    const v = (x: number | null) => (x === null ? null : x / 2)
    return [
      { ...p, underlyingRaw: String(a), valueUsd: v(p.valueUsd), earnedUsd: v(p.earnedUsd), putInCents: Math.round(p.putInCents / 2) },
      { ...p, venue: other[p.venue], ratePct: p.ratePct === null ? null : p.ratePct + 1.1, underlyingRaw: String(u - a), valueUsd: v(p.valueUsd), earnedUsd: v(p.earnedUsd), putInCents: p.putInCents - Math.round(p.putInCents / 2) },
    ]
  }
  return { ...me, positions: (me.positions ?? []).flatMap(half) }
}

export default function Home() {
  const { setSession } = useSession()
  useLang() // 0.1.13: every line on Home reads the language
  const { colors, dark } = useTheme()
  const { data: me, stale, fresh, refetch, asOf, loading, unauthorized, errorStatus } = useMe()
  const { data: activity } = useQuery(activityQuery)
  // 0.1.9: dismissed cards and the visit count live in the store; one visit = one focus of Home (the focus effect below)
  const [dismissed, setDismissed] = useState(readDismissed)
  const [visits, setVisits] = useState(homeVisits)
  // 10-28 (his note): Link a wallet sends the app here with `linked`; a quiet notice says so until OK clears the param
  const { linked } = useLocalSearchParams<{ linked?: string }>()
  // the low-USDC notification's pace (usdc-watch): saved whenever Home measures it, for the background task, which reads no Activity
  useEffect(() => {
    if (me && activity) writeLastAvg(avgDailyRoundupCents(activity.swaps, me.user.pubkey, new Date()))
  }, [me, activity])
  // Its own key (Link a wallet's read of the plain path shares the 'me-usdc' prefix, so the top-up's invalidation refreshes both).
  const { data: usdcRead, isPending: usdcPending } = useQuery({ queryKey: ['me-usdc', me?.user.pubkey, 'sources'], queryFn: () => api<MeUsdcResponse>(ME_USDC_WITH_SOURCES), enabled: !!me, retry: false, staleTime: 60_000 })
  // 0.1.10 (his ruling "Last 30 days total"): with no wallet linked, what their own swaps would have saved. Read once per 12 hours;
  // a failed read shows nothing extra (the plain prompt stays).
  const { data: preview } = useQuery({
    queryKey: ['me-preview', me?.user.pubkey],
    queryFn: () => api<PreviewResponse>('/api/me/preview'),
    enabled: !!me && showLinkPrompt(me),
    retry: false,
    staleTime: 12 * 60 * 60_000,
  })
  const invalidate = useInvalidateMe()
  const [failed, setFailed] = useState(false)
  const [nudged, setNudged] = useState(false)
  // R457: "Add money" is a Pro feature still to come; the greyed button explains itself on a tap instead of doing nothing
  const [addMoneyNote, setAddMoneyNote] = useState(false)
  const [sheetRow, setSheetRow] = useState<CoinRow | null>(null) // R564: the coin whose sheet is open
  // 11-28 (his notes): a landed top-up turns the no-USDC card into one success card with OK; after OK the no-USDC card stays hidden
  // until a read without it lands (Kimi scope 11-28 #3: the re-read can still be stale, and the card must not flash back)
  const [toppedUp, setToppedUp] = useState<{ cents: number; dismissed: boolean } | null>(null)
  const [landed, setLanded] = useState(0) // R195: every landing here and every pull-to-refresh replays the can's wobble
  const now = new Date()
  const today = now.toDateString()
  // R351's device check, DEV builds only: the dev menu's "Grow a bud" adds a local SKR bud; the can then waters it locally (nothing is sent)
  const [devBud, setDevBud] = useState<DevBud | null>(null)
  const [devSplit, setDevSplit] = useState(false) // dev menu: show each lending position split across both venues (R568 check)
  const queryClient = useQueryClient()
  // Perf (10-08): Activity's list is read while Home is up, so the tab opens on data (a failed prefetch is silent; the tab reads again).
  useEffect(() => {
    void queryClient.prefetchQuery(activityQuery)
  }, [queryClient])
  useEffect(() => {
    if (typeof __DEV__ !== 'undefined' && __DEV__) {
      void import('expo-dev-menu')
        .then(({ registerDevMenuItems }) =>
          registerDevMenuItems([
            { name: 'Grow a bud (SKR, local)', callback: () => setDevBud({ budAt: new Date(Date.now() - 1000), wateredAt: null }), shouldCollapse: true },
            { name: 'Clear the dev bud', callback: () => setDevBud(null), shouldCollapse: true },
            { name: 'Garden2 stages', callback: () => router.push('/dev-garden2'), shouldCollapse: true },
            { name: 'Loading screen options', callback: () => router.push('/dev-splash'), shouldCollapse: true },
            { name: 'Split lending across 2 venues (local)', callback: () => setDevSplit((v) => !v), shouldCollapse: true },
          ]),
        )
        .catch(() => {})
    }
  }, [])
  const input = useMemo(
    () => (me ? withDevBud(toGardenInput(me, now, wateredPlantsFor(me.user.wateredAt), readZeroMarks()), devBud) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `now` is taken once per render on purpose; the scene follows the local date
    [me, today, devBud],
  )
  const scene = useMemo(() => (input ? buildScene(input) : null), [input])
  // Garden2 (behind GARDEN2): each coin's stage from its planted dollars (model/garden2.ts stagesFor, the R484G ladder)
  const stages = useMemo(() => (input && GARDEN2 ? stagesFor(input) : null), [input])
  // R521: plants that grew since this phone last showed the garden reveal the step (Garden2 fades it in); then the new stages are seen
  const stagesKey = stages ? JSON.stringify(stages) : ''
  // s6 review C1: held until the launch's loading screen lifts, so the step plays where it can be seen; only then is it marked seen
  const lifted = useSplashLifted()
  const [shown, setShown] = useState<{ key: string; reveal: Partial<Stages> }>({ key: '', reveal: {} })
  if (stages && lifted && shown.key !== stagesKey) setShown({ key: stagesKey, reveal: revealFrom(readSeenStages(), stages) }) // read before the write below
  const reveal = shown.reveal
  useEffect(() => {
    if (stages && lifted) writeSeenStages(stages)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per change of the stages' content, once lifted
  }, [stagesKey, lifted])
  // R533: earnings shown only on the two trees, the shared ladder's count (garden-input.ts: SKR from the pot, stORE from its holding);
  // R535: the basket at the mandarin's foot while withdrawn SKR waits out its 48 h unstake (until it is delivered)
  const extras2 = useMemo(
    () => ({
      fruit: FRUITING ? { mandarin: input?.earned.SKR?.count ?? 0, store: input?.earned.stORE?.count ?? 0 } : {}, // R584: none in v1
      basket: !!me?.basket && !me.basket.delivered,
      stakes: true, // R534: each planted plant's stake, its coin name on it (R556: one line; the rest in the tap label)
    }),
    [input, me?.basket],
  )
  // R356, R357 (10-05, the gap above the garden tightened "a bit", then "by another half"): the garden pulled up under the value block
  // into its own empty sky, never closer than SKY_KEEP to its tallest part (layout.ts valuePull); framed as Garden.tsx frames it
  const { width: screenW } = useWindowDimensions()
  const pull = useMemo(() => {
    if (!scene) return spacing.lg
    if (GARDEN2) return 0 // Garden2's plate keeps its own paper sky above the trees
    const packed = packScene(scene), plants = plantLayouts(packed)
    return valuePull(skyAbove(plants, frameFor(packed, plants, screenW - 2 * spacing.edge)))
  }, [scene, screenW])
  // Coming back to Home reads again: a wallet linked on the web, a planting, a withdrawal show without a pull-down. Leaving it
  // forgets a failed watering and the greyed can's hint (audits/watering-ux, finding 10).
  // 10-27 (his device note: "it did not know I had drained all the USDC. I had to force close the app"): coming back to the APP, not
  // only to the tab (returning from the wallet app or another app keeps Home focused), reads the pot and the wallet's USDC again.
  useEffect(() => {
    const s = AppState.addEventListener('change', (st) => {
      if (st !== 'active') return
      void refetch()
      void queryClient.invalidateQueries({ queryKey: ['me-usdc'] })
    })
    return () => s.remove()
  }, [refetch, queryClient])
  useFocusEffect(
    useCallback(() => {
      void refetch()
      void queryClient.invalidateQueries({ queryKey: ['me-usdc'] })
      setLanded((n) => n + 1)
      countHomeVisit()
      setVisits(homeVisits())
      setDismissed(readDismissed())
      return () => {
        setFailed(false)
        setNudged(false)
      }
    }, [refetch, queryClient]),
  )

  /**
   * The reveal (R55): the API records the moment, the fresh read opens the buds, then the garden plays each one opening from the
   * scene diff. The state comes from the read, never from the gesture. The can's drag onto a plant and its tap send this same
   * watering: the API opens every bud, and the garden opens the plant the can was dropped on first. The can holds its pour while
   * this runs; a failure says so instead of nothing (finding 8) and sends the can home. R199: a success adds no line; the buds
   * opening are the confirmation.
   */
  async function water(): Promise<boolean> {
    if (!me || !scene) return false
    if (devBud && !devBud.wateredAt) {
      setDevBud({ ...devBud, wateredAt: new Date() }) // DEV only: the dev bud is watered locally, the API is never called
      return true
    }
    setFailed(false)
    // R249: the plants with a bud as the watering begins are the ones it opens; kept with the answer's time for the rings
    const buds = [...new Set(scene.parts.flatMap((q) => (q.kind === 'sprout' && q.bud ? [q.plant] : [])))]
    try {
      const answer = await api<{ wateredAt: string }>('/api/water', { method: 'POST', body: {} })
      if (answer?.wateredAt) recordWatering(answer.wateredAt, buds)
      await invalidate()
      return true
    } catch {
      setFailed(true)
      return false
    }
  }


  if (unauthorized) {
    // The token expired or was revoked (R84): back to Welcome.
    void setSession(null)
    return <Redirect href="/" />
  }
  // The first read comes from the cache in one frame; a blank paper ground is quieter than a loading line that would flash (slop: the spinner blink).
  // Audit 10-08: a first read that failed with nothing cached used to leave this blank page for good (no pull-to-refresh either)
  if (!loading && !me)
    return (
      <Screen inset="top">
        <ThemedText tone="secondary">{t('home.unreachable')}</ThemedText>
        <Button title={t('home.tryAgain')} kind="quiet" onPress={() => void refetch()} style={{ alignSelf: 'flex-start' }} />
      </Screen>
    )
  if (loading || !me || !scene) return <View style={{ flex: 1, backgroundColor: colors.background }} />
  const skrUsd = me.pot.skrUsd
  const name = me.user.skrName
  const staked = BigInt(me.pot.skrStakedRaw)
  const totals = gardenTotals(me)
  const value = valueBlock(totals, staked)
  const pause = pauseState(me.wallets)
  // 10-22: the one-tap SOL top-up under the pause lines, for this phone's wallet only; other wallets get a line saying where to add it
  const topUp = topUpOffer(me)
  // 10-26: how long this phone's wallet's USDC lasts at its own pace (its recent round-ups); the background task reads the same pace
  // (saved by the effect above) for the low-USDC notification
  const avg = activity ? avgDailyRoundupCents(activity.swaps, me.user.pubkey, now) : null
  const usdcCents = usdcRead?.usdcRaw != null ? Number(BigInt(usdcRead.usdcRaw) / 10_000n) : null
  const low = topUp.phoneCents === null ? lowUsdcLine(usdcCents, avg) : null
  const postLink = postLinkUsdc({ linked, phone: me.user.pubkey, usdcCents })
  // one top-up on screen: the linked card's Add USDC replaces the amber notice's
  const usdcCard = postLink?.topUp ? null : usdcNotice(me, { usdcCents, low: low !== null })
  const notice = toppedUp && usdcCard?.topUp ? null : usdcCard
  // after OK: once a read lands without the no-USDC card, stop holding it back (a later empty wallet shows it again)
  const usdcCardGone = !usdcCard?.topUp
  // 12-02 (app-wide audit, CRITICAL): this was a useEffect AFTER the early returns above, so a render that returned early (a first
  // sign-in with nothing cached, a 401, an offline first open) had one hook fewer than the next and React threw. State adjusted during
  // render instead (React's documented pattern; guarded, so it settles in one extra render), and no hook below the early returns.
  if (toppedUp?.dismissed && usdcCardGone) setToppedUp(null)
  const stopped = stoppedNotice(me)
  const noWallet = showLinkPrompt(me)
  // R96, R184 and R186: the one line and the can decided together, so they always agree; the can is in colour only while a bud waits.
  // R186: the Next planting row draws inside the garden (directly under it, the can at its bar's end). R199: the line rides in that
  // row too, tucked into the paper under the bar beside the can (WatcherLine's `tuck`).
  const watcher = watcherLine({
    unrevealed: GARDEN2 ? 0 : scene.unrevealed, // Garden2 has no can and no buds to water (R458: growth needs no action)
    failed,
    nudged,
  })
  const nextRow = nextPlantingFor(me, scene, now)
  const wallets = me.wallets.filter((w) => w.status !== 'revoked')
  const receiptLine = lastPlantingLine(me.lastReceipt)
  const walletsRow = walletsLine(wallets)

  // R199: the last planting closes the garden section: straight under the garden (the screen's gap taken back), its row 40 dp plus an
  // 8 dp slop below, so its touch target stays 48 dp while the block stays tight. With no status line it is the row tucked into the
  // paper under the bar beside the can (10-05, his device note: an empty gap there until a tap brought a line).
  const receipt = (tuck?: { room: number; slot: number }) =>
    receiptLine ? (
          <Pressable
            onPress={() => router.push('/activity')}
            accessibilityRole="button"
            accessibilityLabel={t('home.receipt.a11y', { line: receiptLine })}
            hitSlop={{ top: 0, bottom: RECEIPT_SLOP, left: RECEIPT_SLOP, right: RECEIPT_SLOP }}
            style={({ pressed }) => ({
              flexDirection: 'row',
              alignItems: 'center',
              gap: spacing.xs,
              minHeight: TARGET - RECEIPT_SLOP,
              marginTop: tuck ? -Math.max(0, tuck.room - spacing.sm) : -spacing.lg,
              paddingRight: tuck ? tuck.slot : 0,
              opacity: pressed ? 0.6 : 1,
            })}
          >
            {/* R590 (his question "does the underline break into two lines ever?": it could, at a long amount or venue or large text):
                one line always, shrinking a little before it would wrap */}
            <ThemedText variant="caption" tone="secondary" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={{ flex: 1 }}>
              {receiptLine}
            </ThemedText>
            <MaterialCommunityIcons name="chevron-right" size={18} color={colors.textSecondary} />
          </Pressable>
    ) : null
  return (
    <Screen
      inset="top"
      refreshControl={
        <RefreshControl
          refreshing={false}
          onRefresh={() => {
            setLanded((n) => n + 1)
            void refetch()
          }}
          colors={[colors.accent]}
          progressBackgroundColor={colors.surface}
          tintColor={colors.accent}
        />
      }
    >
      <View style={{ gap: 2 }}>
        <MarkedTitle size={22}>{name ? t('home.title.named', { name }) : t('home.title')}</MarkedTitle>
        {/* R589 (his note: "make sure the user understands the garden is in their wallet- the tokens are held in their solana mobile
            wallet"; ruled: a line under the title): indented to the title's words (MarkedTitle's mark 26 + gap 6 at size 22) */}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginLeft: 32 }}>
          <MaterialCommunityIcons name="wallet-outline" size={13} color={colors.textSecondary} />
          <ThemedText variant="caption" tone="secondary">
            {t('home.heldIn')}
          </ThemedText>
        </View>
      </View>
      {/* R448: the switch lives at the top of Rules; R459: Home shows a chip that opens it only while Sprouts is paused */}
      {/* 10-22: a wallet the run paused for want of USDC says what brings it back; the run resumes it, so no switch is needed */}
      {/* 10-27 (his note on the Saga: the no-USDC line "does not read like an error now- it should stand out a bit more (not on red
          though)... a simple top up button that once clicked it opens up the different amounts"): one amber notice, a title that says
          what stops, the lines, and one Top up button that opens the amounts */}
      {linked ? (
        <View style={{ backgroundColor: colors.surface, borderColor: colors.accent, borderWidth: 1, borderRadius: radius.lg, borderCurve: 'continuous', padding: spacing.md, gap: spacing.sm }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
            <MaterialCommunityIcons name="check-circle" size={20} color={colors.accentText} />
            <ThemedText variant="heading" style={{ flex: 1, color: colors.accentText }}>
              {linkedTitle(linked === me.user.pubkey, `${linked.slice(0, 4)}...${linked.slice(-4)}`)}
            </ThemedText>
          </View>
          <ThemedText style={{ fontSize: 14, lineHeight: 20 }}>{t('link.linked.line')}</ThemedText>
          {postLink?.line ? <ThemedText style={{ fontSize: 14, lineHeight: 20 }}>{postLink.line}</ThemedText> : null}
          {postLink?.topUp ? <TopUpButton compact user={me.user.pubkey} cents={TOPUP_DEFAULT_CENTS} done={TOPUP.done} offers={usdcRead?.topUpCents ?? null} sources={usdcRead?.topUpSources ?? null} unavailable={usdcRead?.topUpUnavailable ?? null} waiting={usdcPending} /> : null}
          <Button title={t('home.ok')} kind="quiet" onPress={() => router.setParams({ linked: undefined })} style={{ alignSelf: 'flex-start' }} />
        </View>
      ) : null}
      {toppedUp && !toppedUp.dismissed ? (
        <View style={{ backgroundColor: colors.surface, borderColor: colors.accent, borderWidth: 1, borderRadius: radius.lg, borderCurve: 'continuous', padding: spacing.md, gap: spacing.sm }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
            <MaterialCommunityIcons name="check-circle" size={20} color={colors.accentText} />
            <ThemedText variant="heading" style={{ flex: 1, color: colors.accentText }}>
              {TOPUP.landedTitle(toppedUp.cents)}
            </ThemedText>
          </View>
          <ThemedText style={{ fontSize: 14, lineHeight: 20 }}>{TOPUP.landedLine}</ThemedText>
          <Button title={t('home.ok')} kind="quiet" onPress={() => setToppedUp({ ...toppedUp, dismissed: true })} style={{ alignSelf: 'flex-start' }} />
        </View>
      ) : null}
      {notice ? (
        <View style={{ backgroundColor: colors.warningSurface, borderColor: colors.warning, borderWidth: 1, borderRadius: radius.lg, borderCurve: 'continuous', padding: spacing.md, gap: spacing.sm }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
            <MaterialCommunityIcons name="alert-circle" size={20} color={colors.warning} />
            <ThemedText variant="heading" style={{ flex: 1, color: colors.warning }}>
              {notice.title}
            </ThemedText>
          </View>
          {notice.lines.map((line) => (
            <ThemedText key={line} style={{ fontSize: 14, lineHeight: 20 }}>
              {line}
            </ThemedText>
          ))}
          {notice.topUp ? <TopUpButton compact user={me.user.pubkey} cents={topUp.phoneCents ?? 500} done={TOPUP.done} onDone={(c) => setToppedUp({ cents: c, dismissed: false })} offers={usdcRead?.topUpCents ?? null} sources={usdcRead?.topUpSources ?? null} unavailable={usdcRead?.topUpUnavailable ?? null} waiting={usdcPending} /> : null}
        </View>
      ) : null}
      {stopped ? (
        <View style={{ backgroundColor: colors.warningSurface, borderColor: colors.warning, borderWidth: 1, borderRadius: radius.lg, borderCurve: 'continuous', padding: spacing.md, gap: spacing.sm }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
            <MaterialCommunityIcons name="link-variant-off" size={20} color={colors.warning} />
            <ThemedText variant="heading" style={{ flex: 1, color: colors.warning }}>
              {stopped.title}
            </ThemedText>
          </View>
          {stopped.lines.map((line) => (
            <ThemedText key={line} style={{ fontSize: 14, lineHeight: 20 }}>
              {line}
            </ThemedText>
          ))}
          <Button title={stopped.button} onPress={() => router.push('/connect')} />
        </View>
      ) : null}
      {pause.shown && !pause.on && !pausedOnlyForNoUsdc(me.wallets) ? (
        <Pressable
          onPress={() => router.push('/rules')}
          accessibilityRole="button"
          accessibilityLabel={t('home.pause.a11y', { line: pause.line })}
          style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: TARGET, backgroundColor: colors.warningSurface, borderColor: colors.warning, borderWidth: 1, borderRadius: radius.lg, borderCurve: 'continuous', padding: spacing.md, opacity: pressed ? 0.7 : 1 })}
        >
          {/* 10-27 (his notes "Should it be red?" then "should it be orange then?... I worry a user may not notice its paused"): no red, a
              chosen pause is no error; the same amber as the USDC notice, since both mean nothing plants, with a pause mark */}
          <MaterialCommunityIcons name="pause-circle" size={20} color={colors.warning} />
          <View style={{ flex: 1, gap: 2 }}>
            <ThemedText variant="heading" style={{ color: colors.warning }}>
              {pause.line}
            </ThemedText>
            <ThemedText style={{ fontSize: 14, lineHeight: 20 }}>{t('home.pause.body')}</ThemedText>
          </View>
          <MaterialCommunityIcons name="chevron-right" size={20} color={colors.warning} />
        </Pressable>
      ) : null}
      <RelinkCard me={me} />
      {(() => {
        const { message, ask } = cardsFor(me ?? null, dismissed, visits)
        const close = (id: string) => {
          dismiss(id)
          setDismissed(readDismissed())
        }
        return (
          <>
            {message ? (
              <Card>
                <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm }}>
                  <ThemedText variant="heading" style={{ flex: 1 }}>
                    {message.heading}
                  </ThemedText>
                  <Pressable onPress={() => close(message.id)} accessibilityRole="button" accessibilityLabel={t('home.dismiss')} hitSlop={12}>
                    <MaterialCommunityIcons name="close" size={20} color={colors.textSecondary} />
                  </Pressable>
                </View>
                <ThemedText tone="secondary">{message.body}</ThemedText>
                <Button title={t('home.messageLucas')} onPress={() => router.push('/support')} />
              </Card>
            ) : null}
            {ask ? <QuestionCard key={ask.ref} question={ask.question} askRef={ask.ref} onDone={() => close(ask.ref)} /> : null}
          </>
        )
      })()}
      {termsNeeded(me) ? (
        <Card>
          <ThemedText variant="heading">{t('home.terms.title')}</ThemedText>
          {homeTermsSummary().map((l) => (
            <ThemedText key={l} tone="secondary">{`• ${l}`}</ThemedText>
          ))}
          <Button title={t('home.terms.agree')} onPress={() => router.push('/terms')} />
        </Card>
      ) : null}
      {/* 11-01 (his ruling "A"): with no wallet linked, one green line at the top says what starts the garden; gone once one links */}
      {noWallet && previewLine(preview) ? (
        <ThemedText accessibilityRole="text" style={{ marginBottom: -spacing.xs }}>
          {previewLine(preview)}
        </ThemedText>
      ) : null}
      {noWallet ? (
        <Pressable
          onPress={() => router.push('/connect')}
          accessibilityRole="button"
          accessibilityLabel={t('home.linkPrompt.a11y')}
          style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: TARGET, paddingHorizontal: spacing.lg, backgroundColor: colors.accent, borderRadius: radius.lg, borderCurve: 'continuous', opacity: pressed ? 0.8 : 1 })}
        >
          <MaterialCommunityIcons name="link-variant" size={20} color={colors.onAccent} />
          <ThemedText variant="button" style={{ flex: 1, color: colors.onAccent }}>
            {t('home.linkPrompt')}
          </ThemedText>
          <MaterialCommunityIcons name="chevron-right" size={22} color={colors.onAccent} />
        </Pressable>
      ) : null}
      {/* R355 (10-05, "Value on top", his pick): the money in one compact block right under the status line, above the garden: the
          whole garden in dollars big with "in your garden" under it, Put in and Earned small on the right (R146, R150's numbers). */}
      <View style={{ gap: spacing.xs, marginBottom: -pull }}>
        <View accessible accessibilityLabel={value.a11y} style={{ flexDirection: 'row', alignItems: 'flex-end', gap: spacing.md }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <ThemedText variant="display" numeric numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>
              {value.big}
            </ThemedText>
            <ThemedText variant="label" tone="secondary">
              {value.label}
            </ThemedText>
          </View>
          <View style={{ alignItems: 'flex-end', gap: 2, flexShrink: 0, maxWidth: '50%' }}>
            {value.side.map((tile) => (
              <ThemedText key={tile.id} variant="label" tone="secondary" numeric numberOfLines={1}>
                {`${tile.label} `}
                <ThemedText variant="label" numeric style={tile.id === 'earned' && earnedLabel(totals.earnedUsd)?.positive ? { color: colors.success } : undefined /* R563: green above zero, as the rows (s6 review K5) */}>
                  {tile.value}
                </ThemedText>
              </ThemedText>
            ))}
          </View>
        </View>
        {stale && asOf ? (
          <ThemedText variant="caption" tone="error">
            {staleLine(asOf, now, errorStatus)}
          </ThemedText>
        ) : null}
      </View>
      {GARDEN2 && stages ? (
        <>
          {/* Full bleed in light, and in dark once a dark plate exists (R529); else a paper card inside the gutters (Garden2.tsx) */}
          {/* R590 (his note: "reduce the margin above the garden a tad"): half the screen's gap taken back above it, and FRAME_PAD 48 -> 24 */}
          {/* s6 review K1: this wrapper's bounds reach the card's overhang too (Garden2's root gives it back), taps elsewhere pass through */}
          <View
            pointerEvents="box-none"
            style={{ marginHorizontal: garden2Bleeds(dark) && !dark ? -spacing.edge : 0, marginTop: -spacing.sm, paddingBottom: CARD_OVERFLOW, marginBottom: -CARD_OVERFLOW, zIndex: 2 }}
          >
            {(() => {
              const garden = (w: number, skyPad = 0) => (
                <Garden2
                  skyPad={skyPad}
                  stages={stages}
                  extras={extras2}
                  reveal={reveal}
                  width={w}
                  cardFor={(p) => ({ ...plantCard(devSplit ? devSplitLending(me) : me, ASSET_OF_PLANT[p]), icon: COIN_LOGO[ASSET_OF_PLANT[p]] })}
                  onCard={(c) => c.row && setSheetRow(c.row)}
                  cardOverflow={CARD_OVERFLOW}
                />
              )
              // 10-27 (his note: in dark mode the garden "always stands out... What if we try framing it with bamboo (like the widget)?
              // Dark mode only."): the paper card in the widget's bamboo frame
              // (garden2Bleeds is true in both themes since R529; in dark the frame now takes the garden inside the gutters)
              if (dark) return <BambooFrame width={screenW - 2 * spacing.edge}>{(w) => garden(w, FRAMED_SKY)}</BambooFrame>
              return garden(garden2Bleeds(dark) ? screenW : screenW - 2 * spacing.edge)
            })()}
          </View>
          <NextPlanting row={nextRow} pendingCents={me.nextPlanting.pendingCents} thresholdCents={me.nextPlanting.thresholdCents} />
          {watcher.line ? <WatcherLine text={watcher.line} /> : null}
        </>
      ) : (
      <Garden
        scene={scene}
        labelFor={(plant, bud) => plantLabel(me, plant, bud)}
        live={fresh}
        canReady={watcher.can === 'ready'}
        wobble={landed}
        onWater={water}
        onNudge={() => setNudged(true)}
        row={(can) => (
          <>
            <NextPlanting
              row={nextRow}
              pendingCents={me.nextPlanting.pendingCents}
              thresholdCents={me.nextPlanting.thresholdCents}
              can={can}
            />
            {watcher.line ? (
              <WatcherLine text={watcher.line} tuck={{ room: roomUnderBar(can.s), slot: canSlot(can.s) }} />
            ) : (
              receipt({ room: roomUnderBar(can.s), slot: canSlot(can.s) })
            )}
          </>
        )}
      />
      )}
      {watcher.line || GARDEN2 ? receipt() : null}
      {/* R199: one small step more than the screen's gap before the coins card, so the garden section reads as one block above it. */}
      {/* R236 (10-04, his note): closer under the Last planting row; the row's own touch height already leaves room */}
      <Card style={{ marginTop: -spacing.xs }}>
        {/* R146 and R150: one row per coin, no sentences; R355 moved the total, Put in and Earned to the block above the garden. */}
        {/* R230 (his note, "a more familiar portfolio look, like coinmarketcap's"): one row per coin, the token and the full name with
            the amount under it on the left, the dollars with the coin's status under them on the right; hairlines between rows.
            Replaces R198/R205's one-line rows (the lead rows' larger face goes: every row now has the same two lines). */}
        <View>
          {homeCoinRows(devSplit ? devSplitLending(me) : me).map((r, i) => {
            const earned = earnedLabel(r.earnedUsd)
            return (
            <View key={r.key} style={{ borderTopWidth: i === 0 ? 0 : 1, borderTopColor: colors.hairline }}>
            <Pressable
              onPress={() => setSheetRow(r)}
              accessibilityRole="button"
              accessibilityLabel={coinA11y(coinFullName(r.asset), r.amount, earned?.text ?? null, showPlantMarker(me, r))}
              style={({ pressed }) => ({
                opacity: pressed ? 0.7 : 1,
                flexDirection: 'row',
                alignItems: 'center',
                gap: spacing.md,
                paddingVertical: spacing.md,
                paddingBottom: r.parts ? spacing.xs : spacing.md,
              })}
            >
              <Image source={COIN_LOGO[r.asset]} style={{ width: 40, height: 40, borderRadius: 20 }} />
              <View style={{ flex: 1, gap: 2 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <ThemedText variant="body" style={{ fontFamily: FONT.label, flexShrink: 1 }} numberOfLines={1}>
                    {coinFullName(r.asset)}
                  </ThemedText>
                  {/* 0.1.13 Plant my SKR (his ruling 11-25): the seed marker while the wallet holds $5+ of liquid SKR; the row opens the sheet */}
                  {showPlantMarker(me, r) ? <SeedMark size={15} /> : null}
                </View>
                <ThemedText variant="caption" tone="secondary" numeric numberOfLines={1}>
                  {r.qty}
                </ThemedText>
                {r.locked || r.venue || r.note ? (
                  // R567 (his note): where the coin is, back on the row: locked to the Seed Vault, the lending venue and its rate, or
                  // stORE's mining growth (the earned that positionNote used to append now sits on the right, R563)
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                    <MaterialCommunityIcons name={r.locked ? 'lock-outline' : r.venue ? 'bank-outline' : 'pickaxe'} size={12} color={colors.textSecondary} />
                    <ThemedText variant="caption" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
                      {r.where}
                    </ThemedText>
                  </View>
                ) : null}
              </View>
              <View style={{ alignItems: 'flex-end', gap: 2, flexShrink: 0, maxWidth: '50%' }}>
                <ThemedText variant="body" numeric style={{ fontFamily: FONT.label }}>
                  {r.usd ?? '–'}
                </ThemedText>
                {earned ? (
                  // R563: what this coin earned, green above zero; where it lives moved into the sheet (R564)
                  <ThemedText variant="caption" numeric numberOfLines={1} style={{ color: earned.positive ? colors.success : colors.textSecondary }}>
                    {t('home.coin.earned', { amount: earned.text })}
                  </ThemedText>
                ) : null}
              </View>
            </Pressable>
            {r.parts?.map((p) => {
              // R568: a coin at several venues lists each venue under it, indented to the name: the venue and rate, its share
              // (and its earned, green above zero); tapping one opens that venue's own sheet and Withdraw
              const pe = earnedLabel(p.earnedUsd)
              return (
                <Pressable
                  key={p.key}
                  onPress={() => setSheetRow(p)}
                  accessibilityRole="button"
                  accessibilityLabel={coinA11y(p.where ?? '', p.amount, pe?.text ?? null, false)}
                  style={({ pressed }) => ({
                    opacity: pressed ? 0.7 : 1,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 4,
                    marginLeft: 40 + spacing.md,
                    paddingVertical: spacing.xs + 2,
                    minHeight: TARGET, // s6 review C5/K8: each opens a venue's Withdraw; the app's 48 dp touch floor
                  })}
                >
                  <MaterialCommunityIcons name="bank-outline" size={12} color={colors.textSecondary} />
                  <ThemedText variant="caption" tone="secondary" numberOfLines={1} style={{ flex: 1 }}>
                    {p.where}
                  </ThemedText>
                  <ThemedText variant="caption" numeric numberOfLines={1}>
                    {`${p.qty}  ${p.usd ?? ''}`}
                    {pe?.positive ? <ThemedText variant="caption" numeric style={{ color: colors.success }}>{`  ${pe.text}`}</ThemedText> : null}
                  </ThemedText>
                </Pressable>
              )
            })}
            {r.parts ? <View style={{ height: spacing.sm }} /> : null}
            </View>
            )
          })}
        </View>
        <View style={{ flexDirection: 'row', gap: spacing.sm }}>
          <Link href="/withdraw" asChild>
            <Button title={t('home.withdraw')} kind="quiet" onPress={() => {}} style={{ flex: 1 }} />
          </Link>
          <Button
            title={t('home.addMoney')}
            kind="quiet"
            onPress={() => setAddMoneyNote((v) => !v)}
            accessibilityLabel={t('home.addMoney.a11y')}
            style={{ flex: 1, opacity: 0.45 }}
          />
        </View>
        {addMoneyNote ? (
          <ThemedText variant="caption" tone="secondary" style={{ textAlign: 'center' }}>
            {t('home.addMoney.note')}
          </ThemedText>
        ) : null}
      </Card>
      <MoveCard me={me} />
      {walletsRow ? (
        <Pressable
          onPress={() => router.push('/settings')}
          accessibilityRole="button"
          accessibilityLabel={t('home.wallets.a11y', { line: walletsRow })}
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
            minHeight: TARGET,
            paddingHorizontal: spacing.lg,
            backgroundColor: colors.surface,
            borderRadius: radius.lg,
            borderCurve: 'continuous',
            opacity: pressed ? 0.7 : 1,
          })}
        >
          <ThemedText style={{ flex: 1 }}>{walletsRow}</ThemedText>
          <MaterialCommunityIcons name="chevron-right" size={22} color={colors.accentText} />
        </Pressable>
      ) : null /* 11-01: no wallet linked = the green line at the top (ruling "A"); this bottom card is gone */}
      {me.basket ? (
        <Card>
          <ThemedText>{basketLine(formatSkr(BigInt(me.basket.amountRaw), skrUsd), me.basket.readyAt, now)}</ThemedText>
        </Card>
      ) : null}
      <CoinSheet me={me} row={sheetRow} onClose={() => setSheetRow(null)} />
    </Screen>
  )
}
