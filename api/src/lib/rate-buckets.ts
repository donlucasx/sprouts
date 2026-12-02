/**
 * The rate limiter's token buckets (auth-guard's rateLimited / rateExhausted), in a module with no imports so the test setup can
 * reset them without loading auth-guard's session and database modules ahead of a test's own mocks (12-02).
 */
export const buckets = new Map<string, { tokens: number; at: number }>();

/** Tests only (tests/setup): every bucket starts full again, so one test's calls never spend the next test's allowance. */
export function resetRateLimits(): void {
  buckets.clear();
}
