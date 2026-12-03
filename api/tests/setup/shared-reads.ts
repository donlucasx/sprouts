import { beforeEach } from "vitest";
import { clearSharedReads } from "@/lib/memo";
import { resetRateLimits } from "@/lib/rate-buckets";
import { clearSessionMemo } from "@/lib/session-memo";

// The shared-read memo is module state: each test starts from fresh reads so its mocks and repo rows are what the route sees.
// 12-02 (audit 1.6/1.10): so do the rate-limit buckets (per-user ceilings on signed-in routes): one test's calls never spend the next's.
// 12-03: and the session memo (session-memo.ts), so a test that revokes a row in the repo sees the 401.
beforeEach(() => { clearSharedReads(); resetRateLimits(); clearSessionMemo(); });
