import { apiError } from "@/lib/api-error";
import { langOf } from "./i18n";
import { forgetOwnerReads } from "./memo";
import { NextResponse } from "next/server";
import { readSession, type Session } from "./session";

/** 12-02 (audit 1.10): signed-in calls per user per minute, any route (per instance, like every bucket here). */
export const SESSION_LIMIT_PER_MIN = 120;

/** The signed-in Seeker behind a request (and the hash of its token, for sign-out), or the 401 to return. */
export async function requireSession(request: Request): Promise<Session | NextResponse> {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const session = token ? await readSession(token) : null;
  if (!session) return apiError("sign_in_first", { error: "Sign in first." }, { status: 401 }, langOf(request));
  // 12-02 (app-wide audit 1.10): one ceiling on every signed-in call, per user, so a loop on a build or read route cannot spend the
  // shared Helius/Jupiter budget the daily run needs. Generous (2 a second on average): the app's own reads stay far under it.
  if (rateLimited(`session:${session.pubkey}`, SESSION_LIMIT_PER_MIN, 60_000)) return apiError("rate_limited", { error: "Too many requests. Try again in a minute." }, { status: 429 }, langOf(request));
  // 11-25: any write this user makes (a save, a watering, Terms, a confirm) clears their cached Home answers and chain reads here.
  if (request.method !== "GET") forgetOwnerReads(session.pubkey);
  return session;
}

/**
 * The caller's IP as the platform saw it, for the rate limits (security R207 #7). On Vercel the edge sets `x-real-ip` and
 * OVERWRITES `x-forwarded-for` with the client's address (docs: "does not forward external IPs to prevent spoofing"), so a client
 * cannot rotate its bucket by sending its own header. `x-real-ip` is read first (what `@vercel/functions` ipAddress reads); if
 * `x-forwarded-for` ever carries a list, the LAST entry is the hop the platform appended, never the client's prefix. Off Vercel
 * (`next dev`, tests) no header is trusted and every caller shares one "local" bucket.
 */
export function clientIp(request: Request): string {
  if (!process.env.VERCEL) return "local";
  const real = request.headers.get("x-real-ip")?.trim();
  if (real) return real;
  const hops = (request.headers.get("x-forwarded-for") ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  return hops.at(-1) ?? "unknown";
}

import { buckets } from "./rate-buckets";

/** True when `key`'s bucket has no whole token left (a peek: it spends nothing). Same refill as rateLimited. */
export function rateExhausted(key: string, limit = 10, windowMs = 60_000): boolean {
  const b = buckets.get(key);
  if (!b) return false;
  return Math.min(limit, b.tokens + ((Date.now() - b.at) / windowMs) * limit) < 1;
}

/**
 * A small per-key token bucket for the public routes: `limit` calls per `windowMs`. In-memory and PER INSTANCE (security R207 #7,
 * accepted for the beta): Vercel may run several instances, so the real ceiling is `limit` times the warm instances, and a cold
 * start forgets every bucket. It slows a loop from one address; it is not a quota. A shared counter would need a table.
 */
export function rateLimited(key: string, limit = 10, windowMs = 60_000): boolean {
  const now = Date.now();
  const b = buckets.get(key) ?? { tokens: limit, at: now };
  const refill = ((now - b.at) / windowMs) * limit;
  b.tokens = Math.min(limit, b.tokens + refill);
  b.at = now;
  if (b.tokens < 1) {
    buckets.set(key, b);
    return true;
  }
  b.tokens -= 1;
  buckets.set(key, b);
  return false;
}
