import { loadSession } from "./session";
import { currentLang, t } from "@/i18n";
import { en } from "@/i18n/en";
import Constants from "expo-constants";
/** The app's own version (app.json), sent with every request. */
const APP_VERSION: string = Constants.expoConfig?.version ?? "0.0.0";
import { LEND_MOCK, mockAfter, mockBefore } from "./lend-mock";
import type { Asset, AutoVenue, LendAsset, LiveAsset, Stop, Split, Pins, Venue } from "./coins";
import type { TopUpSource, TopUpUnavailable } from "./topup";
export { ASSETS } from "./coins";
export type { Asset, AutoVenue, LendAsset, LiveAsset, Stop, Split, Pins, Venue } from "./coins";

/** The API's origin: public, overridable at build time through eas.json's env (Task 0 ruling: no env file in the app). */
export const API_ORIGIN = process.env.EXPO_PUBLIC_API_ORIGIN ?? "https://sprouts.money";

export class ApiError extends Error {
  /** The API's machine code for this error (0.1.13 Spanish pass P8, api/src/lib/api-error.ts); undefined from an older API or when
   *  the failure is the app's own (no answer). Match on it, never on `message`, which may be Spanish. */
  public code?: string;
  /** `body` is the route's parsed JSON when it had one (the move's 409 carries `partial` and `unwrapTransaction`). */
  constructor(public status: number, message: string, public body?: Record<string, unknown>) {
    super(message);
    const code = body?.code;
    if (typeof code === "string" && code.length > 0) this.code = code;
  }
}

/** A reply that is not JSON (a gateway timeout page, an empty 5xx): whether anything moved is not known, so it never says "Nothing moved." */
export const API_UNANSWERED = en["api.unanswered"];
/** 0.1.13 Spanish pass P6 (e): the line a failure carries, in the current language (the constant above is the English, for tests).
 *  Only the app's own lines: a server's `error` text is shown as it came. */
export const apiUnanswered = (): string => t("api.unanswered");
export const requestFailed = (status: number): string => t("api.requestFailed", { status });

/**
 * 12-02 (app-wide audit): React Native's fetch has no timeout, so a dropped connection left a confirm spinner (Back disabled) up for
 * good. A call without its own signal gives up after this long; every user route answers inside its 60 s maxDuration, so this never
 * cuts a real answer. Giving up reads as "not known yet" (API_UNANSWERED), never "Nothing moved": the request may have been sent.
 */
export const API_TIMEOUT_MS = 75_000;

/** One fetch for every call: JSON in, JSON out, the session bearer when there is one, the API's own sentence on failure. */
export async function api<T>(path: string, init: { method?: "GET" | "POST" | "PUT"; body?: unknown; auth?: boolean; signal?: AbortSignal } = {}): Promise<T> {
  if (LEND_MOCK) {
    const m = mockBefore(path, init.method ?? "GET", init.body);
    if (m && "error" in m) throw new ApiError(m.error.status, m.error.message);
    if (m) return m.answer as T;
  }
  // 0.1.13: the language the app shows, so the server answers its messages in it (English when it has none).
  // x-sprouts-app (0.1.13): the server offers a top-up route only to a version that can sign it (WhirlpoolSwapV2).
  const headers: Record<string, string> = { "content-type": "application/json", "accept-language": currentLang(), "x-sprouts-app": APP_VERSION };
  if (init.auth !== false) {
    const s = await loadSession();
    if (s) headers.authorization = `Bearer ${s.token}`;
  }
  let res: Response;
  let text: string;
  const t0 = Date.now();
  const timeout = init.signal ? null : new AbortController();
  const timer = timeout ? setTimeout(() => timeout.abort(), API_TIMEOUT_MS) : null;
  try {
    res = await fetch(`${API_ORIGIN}${path}`, { method: init.method ?? "GET", headers, body: init.body === undefined ? undefined : JSON.stringify(init.body), signal: init.signal ?? timeout?.signal });
    text = await res.text();
  } catch (e) {
    // A dropped connection can land after the request was sent: the outcome is unknown, so it is never "Nothing moved." (an abort is the caller's own).
    if (init.signal?.aborted) throw e;
    // Dev builds only: the real network error behind the generic line (10-07: the Seeker's sign-in got 200 at the API, the app saw nothing).
    if (typeof __DEV__ !== "undefined" && __DEV__) console.warn(`[api] ${path} threw: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
    throw new ApiError(0, apiUnanswered());
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (typeof __DEV__ !== "undefined" && __DEV__) console.log(`[api] ${init.method ?? "GET"} ${path} ${res.status} ${Date.now() - t0} ms`);
  let json: { error?: string } = {};
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      // null, a number or an array is not an answer this API gives: unknown outcome, not a TypeError on json.error.
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      json = parsed as { error?: string };
    } catch {
      if (typeof __DEV__ !== "undefined" && __DEV__) console.warn(`[api] ${path} ${res.status} not JSON: ${text.slice(0, 160)}`);
      throw new ApiError(res.status, apiUnanswered());
    }
  }
  if (!res.ok) throw new ApiError(res.status, json.error ?? (res.status >= 500 ? apiUnanswered() : requestFailed(res.status)), json as Record<string, unknown>);
  return (LEND_MOCK ? mockAfter(path, json) : json) as T;
}

// Response types the screens use. Every raw amount is a decimal string (bigint on the wire). Contracts section 5; the fields Track A
// adds are OPTIONAL here on purpose (the app ships before the API and phones keep cached reads): read them with `?? default`.
export type VetoReason = "incentive_spike" | "near_full" | "deposits_fleeing" | "data_suspect";
export type MoveStatus = "open" | "dismissed" | "expired" | "done" | "failed";
/** Why a paused wallet is paused (/api/me, 10-22; absent from an older API): the daily run's own pause for want of USDC, which it
 *  ends by itself once the wallet holds `resumeAtCents` (threshold + network fee), or the user's, which only their resume ends.
 *  `needCents` is what the run wanted to pull when it paused (null when unknown). */
export type WalletPause = { reason: "no_usdc"; needCents: number | null; resumeAtCents: number } | { reason: "user" };
/** GET /api/me/usdc (Home and Link a wallet read it): this phone's wallet's USDC, the top-up amounts its SOL covers ([] = none, the
 *  address to send USDC to is shown; null or absent = unknown), and (0.1.12 API, absent from an older one) the coins it can top up from. */
export type MeUsdcResponse = { usdcRaw: string | null; topUpCents?: number[] | null; solLamports?: string | null; topUpSources?: TopUpSource[] | null;
  /** 0.1.13 API, with ?sources=1 for a 0.1.13 phone: SKR and SOL when they cannot pay, and why (the no-USDC card's greyed rows). */
  topUpUnavailable?: TopUpUnavailable[] | null;
  /** Task 17b, only with ?setup=1 (absent from an older API): this wallet's missing coin accounts a link would set up, 0..7. */
  setupAccounts?: number };

/** One wallet-held leg as /api/me serves it (zero balances are omitted); USDC_LEND/SOL_LEND are one aggregated row each, heldRaw in UNDERLYING units. */
export type Holding = { asset: LiveAsset; heldRaw: string; putInCents: number; valueUsd: number | null; earnedUsd: number | null; earnedUnderlyingRaw: string | null; growthPct?: number | null };
/** Contracts 5.2: one lending position per (asset, venue) with receiptRaw > 0. receiptRaw in receipt units; underlyingRaw in USDC 6 / SOL 9. */
export type LendingPosition = { asset: LendAsset; venue: AutoVenue; receiptMint: string; receiptRaw: string; underlyingRaw: string; valueUsd: number | null; ratePct: number | null; avg7Pct: number | null; earnedUsd: number | null; putInCents: number; withdrawableUsd: number | null; poolFull: boolean };
/** Contracts 7.2: the two-line garden sign the API serves ready to draw. */
export type LendSign = { line1: "USDC" | "SOL"; line2: string; venue: AutoVenue; ratePct: number };
/** Contracts 5.4. */
export type MoveProposal = { id: string; ts: string; asset: LendAsset; from: AutoVenue; to: AutoVenue; receiptRaw: string; valueUsd: number; fromAvg7Pct: number; toAvg7Pct: number; gain30dUsd: number; costUsd: number;
  /** A redeem signature is stored: the move is under way (C-I2 4). Absent on older answers. */
  inFlight?: boolean };
export type FoundVenue = { day: string; project: string; symbol: string; asset: "USDC" | "SOL"; apyBasePct: number | null; tvlUsd: number | null; note: string | null };
/** Contracts 5.1. */
export type VenueRow = { venue: Venue; asset: LendAsset; name: string; auto: boolean; supplyPct: number | null; rewardsPct: number | null; avg7Pct: number | null; daysMeasured: number; utilizationPct: number | null; tvlUsd: number | null; withdrawableUsd: number | null; eligible: boolean; verdict: "ok" | "avoid" | null; reason: VetoReason | null; picked: boolean; note: string | null };
export type VenuesResponse = { day: string; venues: VenueRow[]; picks: Partial<Record<LendAsset, AutoVenue | null>>; why: string | null; found: FoundVenue[] };
/** The Yield Manager block of /api/me. `changedDay` is a UTC date; `stopSplit` is today's split for the user's stop (the stop default before the first run). */
export type Manager = { managed: boolean; stop: Stop; pins: Pins; changedDay: string | null; undoAvailable: boolean; why: string | null; fallback: string | null; stopSplit: Split;
  picks?: Partial<Record<LendAsset, AutoVenue | null>>; legsEnabled?: LiveAsset[] | null };   // contracts 5.2: legsEnabled null = not leashed
/** One split change as /api/activity serves it; old rows carry JitoSOL/JupSOL keys (contracts 5.7), so the maps are partial and string-keyed. */
/** `managed` is the switch after a save by you; `turnedOn` when that save moved it off to on (absent on rows from before 10-01). */
export type SplitRow = { ts: string; by: "manager" | "you" | "undo"; from: Partial<Record<string, number>>; to: Partial<Record<string, number>>; stop: string | null; why: string | null; fallback: string | null; managed?: boolean | null; turnedOn?: boolean };

export type MeResponse = {
  /** Season 11-23 (slow opening): coins in the split that wait to join the garden. Absent from an older API. */
  opening?: { plantedCents: number; waiting: { asset: LiveAsset; afterCents: number }[] } | null;
  user: { pubkey: string; skrName: string | null; joinedAt: string; wateredAt: string | null };
  pot: {
    skrStakedRaw: string; skrPutInRaw: string; skrEarnedRaw: string; skrPickedRaw: string; skrPrincipalPickedRaw: string; joinedValueRaw: string;
    fruit: number; nextFruitProgress: number; skrUnstakingRaw: string; skrUnstakeReadyAt: string | null;
    storeRaw: string; storePutInRaw: string; storeEarnedRaw: string; storeRedeemRate: string | null;
    skrUsd: number | null; storeUsd: number | null; asOf: string;
  };
  holdings: Holding[];
  manager: Manager;
  history: {
    plantings: { id: string; ts: string; asset: Asset; usdcInCents: number; amountOutRaw: string; feeCents: number; signature: string | null; venue?: AutoVenue | null }[];
    picks: { ts: string; asset: Asset; amountRaw: string }[];
  };
  nextPlanting: { pendingCents: number; thresholdCents: number; capLeftCents: number; asset: LiveAsset };
  lastReceipt: { ts: string; usdcPulledCents: number; networkFeeCents: number; asset: Asset; amountOutRaw: string; feeCents: number; feeAmountRaw?: string; usdPrice: number | null; signature: string | null; venue?: AutoVenue | null } | null;
  basket: { id: string; asset: "SKR"; amountRaw: string; unstakeTs: string; readyAt: string; delivered: boolean; deliveredSignature: string | null } | null;
  /** stopped (10-27): why Sprouts stopped a revoked wallet on its own (its USDC approval gone, or its link removed outside the app); null
   * or absent when the user revoked it, or from an older API. */
  wallets: { pubkey: string; status: "active" | "paused" | "revoked"; dailyCapCents: number; linkModel?: "puller" | "leash"; pause?: WalletPause | null; stopped?: "approval" | "outside" | null }[];
  rules: {
    roundupOn: boolean; roundupToCents: number; pctOn: boolean; pctBps: number; pctThresholdCents: number; plantThresholdCents: number; plantMaxDays: number; dailyCapCents: number;
    managed: boolean; stop: Stop; pins: Pins; allocation: Split;
    /** 0.1.10: absent from an older API (normalizeMe fills false, false, 10). */
    smallOn: boolean; perSwapOn: boolean; perSwapCents: number;
  };
  // contracts 5.2, Track A: absent from the API on main a6d6f32
  positions?: LendingPosition[];
  /** R360: "failed" when the API could not read the lending receipts (positions is then empty, not zero); absent on an API before it. */
  positionsRead?: "ok" | "failed";
  lendSigns?: Partial<Record<LendAsset, LendSign | null>>;
  relink?: { needed: boolean; wallets: { pubkey: string; via: "app" | "link_page" }[] };
  terms?: { currentVersion: string; acceptedVersion: string | null; acceptedAt?: string | null };
  /** 0.1.9 (API tasks 1-3), all absent from an older API: the one-time note, at most one question, and the server-chosen reminder. */
  message?: { id: string; heading: string; body: string; action: "message_us" } | null;
  ask?: { question: "wallet_removed" | "brought_you"; ref: string } | null;
  reminder?: { id: string; kind: "link_new" | "usdc_waiting" | "relink" | "idle" | "link_unfinished"; title: string; body: string; route: "/connect" | "/home" } | null;
  moveProposal?: MoveProposal | null;
  /** 0.1.13 Plant my SKR: the Seed Vault wallet's own liquid SKR (raw base units) and its dollars (cents), from $5; null under it, when
   * unread or switched off; absent from an older API (read as null: no marker). */
  idleSkr?: { raw: string; usdCents: number } | null;
};

/** As GET /api/activity answers (Plan 2 Task 2), newest first, fifty of each. Contracts 5.7 adds the optional lists. */
export type ActivityResponse = {
  splits: SplitRow[];
  swaps: { signature: string; ts: string; walletPubkey: string; usdSizeCents: number | null; class: string; roundupCents: number; plantingId: string | null }[];
  plantings: {
    id: string; ts: string; status: "sent" | "confirmed" | "failed"; signature: string | null; usdcPulledCents: number; networkFeeCents: number;
    legs: { asset: Asset; usdcInCents: number; amountOutRaw: string; feeCents: number; feeAmountRaw: string; usdPrice: number | null; venue?: AutoVenue | null }[];
  }[];
  withdrawals: {
    id: string; ts: string; asset: Asset; source: "sprouts" | "wallet"; amountRaw: string | null; principalRaw: string;
    unstakeSignature: string | null; withdrawSignature: string | null; cancelled: boolean; delivered: boolean;
  }[];
  /** underlyingRaw: string | null on the API (null when the amount is not known); null or absent, the line names the coin and no amount. */
  /** R359: `whole` false = part of the position (the rest keeps earning); absent on rows from before it. */
  lendWithdrawals?: { ts: string; asset: LendAsset; venue: AutoVenue; receiptRaw: string; underlyingRaw?: string | null; signature: string; whole?: boolean }[];
  moves?: { ts: string; asset: LendAsset; from: AutoVenue; to: AutoVenue; receiptRaw: string; status: MoveStatus }[];
  found?: FoundVenue[];
  /** 10-27: the Add USDC top-ups that landed (usdcRaw: USDC base units, exactly what arrived); absent from an older API. */
  /** `coin` (11-24 API): the symbol of the coin that paid; null for a top-up recorded before, absent from an older API. */
  topUps?: { ts: string; signature: string; usdcRaw: string; coin?: string | null }[];
  /** 10-28: links and revokes; absent from an older API. `why` on a revoke: the user, the USDC approval removed, or unlinked outside. */
  wallets?: { ts: string; kind: 'linked' | 'revoked'; wallet: string; why: 'user' | 'approval' | 'outside' | null; signature: string | null }[];
  /** 0.1.13 Plant my SKR: the stakes from this wallet that landed (amountRaw: SKR base units); absent from an older API. */
  skrPlants?: { ts: string; signature: string; amountRaw: string }[];
};

/** 0.1.10 (API GET /api/me/preview): what the signed-in wallet's last 30 days of swaps would have saved. Read from the chain. */
export type PreviewResponse = { days: number; swaps: number; savedCents: number; perSwapSavedCents: number; partial: boolean }
