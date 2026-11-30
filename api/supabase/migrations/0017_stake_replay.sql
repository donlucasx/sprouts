-- 11-30 (Kimi stake-replay scope; owner "Ship now, source fix next" + "proceed"): the SKR history replay's per-user state. SHADOW ONLY:
-- the replay reads the staking program's own events (exact shares and SKR at that moment) after a cursor and compares the result with the
-- chain and the ledger; nothing here is shown to users or booked. One row per user: the resume point and the running sums since the join.
-- Additive only. Run BEFORE the API deploy (without it the reconcile route's replay step fails, is logged, and the reconcile still runs).
create table if not exists stake_replay (
  user_pubkey text primary key references users(seed_vault_pubkey) on delete cascade,
  cursor_signature text,
  cursor_ts timestamptz,
  replay_shares numeric not null,
  own_net_shares numeric not null,
  sprouts_net_shares numeric not null,
  status text not null default 'ok',
  updated_at timestamptz not null default now()
);
alter table stake_replay enable row level security;
