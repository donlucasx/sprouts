-- 12-02 (app-wide audit 3.4, Kimi 4): indexes for the reads that run per user or per daily run. Before, every one of these was a
-- sequential scan; at ~1,800 users that is cheap, at 10x it is the database's main load. Additive only, no data change.
-- Run in the Supabase SQL editor RIGHT AFTER the API deploy (Kimi review #4: the rebuilt swaps_unplanted below matches only the new
-- unplantedSwaps query; before the deploy the old query cannot use it). `if not exists` makes a re-run safe. Each build takes a brief
-- write lock (not CONCURRENTLY: the SQL editor runs a transaction); sub-second at today's sizes.

-- plantings: per-user history and the confirmed ledger (listConfirmedPlantings, recentPlantings, hasPlanting), the stuck-`sent`
-- reconcile and the booking repair (by status and time).
create index if not exists plantings_user_status_ts on plantings (user_pubkey, status, ts);
create index if not exists plantings_status_ts on plantings (status, ts);

-- (planting_legs and swap_parts need none: their primary keys start with planting_id.)

-- events: the per-user timeline (by kinds, newest first) and the per-kind daily reads (the ops counts).
create index if not exists events_user_kind_id on events (user_pubkey, kind, id);
create index if not exists events_kind_ts on events (kind, ts);

-- swaps: the recent-swaps list per wallet (the unplanted ones already have swaps_unplanted).
create index if not exists swaps_wallet_ts on swaps (wallet_pubkey, ts);

-- withdrawals: per-user history (newest first) and the crank's open ones.
create index if not exists withdrawals_user_unstake on withdrawals (user_pubkey, unstake_ts);
create index if not exists withdrawals_open on withdrawals (unstake_ts) where withdraw_signature is null and cancel_signature is null and skipped_at is null;

-- stake_adjustments: the reconcile's per-user ledger.
create index if not exists stake_adjustments_user_ts on stake_adjustments (user_pubkey, ts);

-- swaps_unplanted (0001) follows unplantedSwaps, which since 12-02 (audit 1.1) leaves out zero round-ups (whole-dollar swaps: they owe
-- nothing and are no longer claimed into plantings). Rebuilt with that predicate so they never enter the index.
drop index if exists swaps_unplanted;
create index swaps_unplanted on swaps (wallet_pubkey, ts, signature) where planting_id is null and roundup_cents > 0;
