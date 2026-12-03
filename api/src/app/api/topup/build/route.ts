import { langOf } from "@/lib/i18n";
import { apiError } from "@/lib/api-error";
import { NextResponse } from "next/server";
import { z } from "zod";
import { address, isAddress } from "@solana/kit";
import { rateLimited, requireSession } from "@/lib/auth-guard";

/** 12-02 (audit 1.6): top-up builds per user per minute (a person tries a few amounts and sources; never dozens). */
const TOPUP_BUILD_LIMIT = 6;
import { buildTopUp, topUpCapsFor, TopUpRefused, TOPUP_COPY, TOPUP_DEFAULT_CENTS, TOPUP_MAX_CENTS, TOPUP_MIN_CENTS } from "@/lib/topup";
import { withAppErrorLog, withReason } from "@/lib/failure-log";
import { getRepo } from "@/db/repo";
import { rulesRowToRules } from "@/db/types";
import { TOPUP_SETUP_MAX } from "@/lib/user-setup";

export const runtime = "nodejs";

// Task 7: `inputMint` (0.1.12) is the coin to swap; absent (0.1.11) or the wSOL mint = the SOL top-up exactly as before.
// Task 17a: `setupMax` (the new app's opt-in for the user-paid setup creates); absent = 0 = today's bytes. Not .strict(): an unknown key
// from a newer app is dropped, never refused (Kimi).
const Body = z.object({
  cents: z.number().int().min(TOPUP_MIN_CENTS).max(TOPUP_MAX_CENTS).optional(),
  inputMint: z.string().optional(),
  setupMax: z.number().int().min(0).max(TOPUP_SETUP_MAX).optional(),
});

/**
 * The SOL top-up's unsigned transaction (10-22): swap the signed-in Seeker wallet's own SOL to `cents` of USDC (default $5, $2 to $25),
 * Jupiter ExactOut, no Sprouts fee, simulated before the wallet sees it. Answers { transaction, usdcRaw, maxLamports?, inputMint, maxInRaw }
 * (maxLamports for SOL only; Task 7: any verified coin the wallet holds, by `inputMint`), or { error }
 * with a sentence the app shows as it is. Moves nothing and records nothing: the user signs, POST /api/topup/confirm sends.
 */
async function postHandler(request: Request) {
  const lang = langOf(request);
  const session = await requireSession(request);
  if (session instanceof NextResponse) return session;
  // 12-02 (app-wide audit 1.6): every build asks Jupiter for a fresh quote and swap, and user calls go ahead of the daily run's in the
  // shared Jupiter lane: an unbounded loop here could make the run skip wallets as "jupiter busy". Like stake/build, per user.
  if (rateLimited(`topup-build:${session.pubkey}`, TOPUP_BUILD_LIMIT, 60_000)) return apiError("jupiter_busy", { error: TOPUP_COPY.busy }, { status: 429 }, lang);
  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return apiError("topup_bad_amount", { error: "Pick an amount from $2 to $25." }, { status: 400 }, lang);
  const { inputMint } = parsed.data;
  if (inputMint !== undefined && !isAddress(inputMint)) return apiError("topup_bad_source", { error: TOPUP_COPY.notSource }, { status: 400 }, lang);
  try {
    const setup = { max: parsed.data.setupMax ?? 0, rules: async () => rulesRowToRules(await (await getRepo()).getRules(session.pubkey)) };
    return NextResponse.json(await buildTopUp(address(session.pubkey), parsed.data.cents ?? TOPUP_DEFAULT_CENTS, inputMint === undefined ? undefined : address(inputMint), setup, topUpCapsFor(request)));
  } catch (e) {
    if (e instanceof TopUpRefused) return withReason(apiError(e.code, { error: e.message }, { status: e.status }, lang), e.reason);   // 11-27: jupiter_busy for Jupiter's 429s; 12-02: the cause rides the error log
    console.error(`/api/topup/build: ${e instanceof Error ? e.message : String(e)}`);
    return apiError("topup_not_now", { error: TOPUP_COPY.notNow }, { status: 503 }, lang);
  }
}
export const POST = withAppErrorLog("topup/build", postHandler);
