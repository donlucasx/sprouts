-- 11-30 (Kimi share-gap scope B): the SKR stake reconcile moves out of the plant run into its own daily route (/api/cron/reconcile,
-- 12:00 UTC), with every user (listUsers was capped at 1000 rows) and bounded parallelism. Like swap_check_runs (0014): its own lock
-- (claim_reconcile_run, the same rules as claim_cron_run) and record (summary.reconciled, the shape the plant run wrote; the next run
-- reads yesterday's deferred users from it).
-- Additive only: no existing table, column or row changes. Run BEFORE the API deploy: the new route claims here on every run (without
-- it the route answers 500 and alerts; the plant run no longer reconciles).
create table if not exists reconcile_runs (
  day date primary key,
  started_at timestamptz not null,
  finished_at timestamptz,
  ok boolean,
  summary jsonb
);
alter table reconcile_runs enable row level security;

create or replace function claim_reconcile_run(p_day date, p_now timestamptz, p_stale_before timestamptz) returns boolean
language plpgsql as $$
declare hit integer;
begin
  insert into reconcile_runs (day, started_at) values (p_day, p_now)
  on conflict (day) do update set started_at = excluded.started_at, finished_at = null, ok = null, summary = null
  where reconcile_runs.finished_at is not null or reconcile_runs.started_at < p_stale_before;
  get diagnostics hit = row_count;
  return hit = 1;
end;
$$;
