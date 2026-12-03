-- 12-03 (Supabase egress, Kimi scope 3): one call returns everything /api/me reads for one user, so a Home refresh is ~1 request
-- instead of ~20 (egress on the free plan tracks the request count, ~1 KB of headers each). The rows are to_jsonb(table row): the
-- same column names and the same JSON values PostgREST sends today, so the API's row mappers read them unchanged. Each list keeps
-- the order the per-table read uses. Run in the Supabase SQL editor AFTER the API deploy (until it exists, /api/me reads per table
-- as before). Only the server's key may call it: execute is revoked from public, anon and authenticated.
create or replace function me_rows(p_user text, p_kinds text[], p_max int)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'v', 1,
    'user', (select to_jsonb(u) from users u where u.seed_vault_pubkey = p_user),
    'rules', (select to_jsonb(r) from rules r where r.user_pubkey = p_user),
    'wallets', coalesce((select jsonb_agg(to_jsonb(w) order by w.created_at) from wallets w where w.user_pubkey = p_user), '[]'::jsonb),
    'plantings', coalesce((select jsonb_agg(to_jsonb(p) order by p.ts, p.id) from plantings p where p.user_pubkey = p_user and p.status = 'confirmed'), '[]'::jsonb),
    'has_planted', exists (select 1 from plantings p where p.user_pubkey = p_user and p.status in ('sent', 'confirmed')),
    'legs', coalesce((select jsonb_agg(to_jsonb(l) order by l.planting_id, l.asset) from planting_legs l
                      where l.planting_id in (select p.id from plantings p where p.user_pubkey = p_user and p.status = 'confirmed')), '[]'::jsonb),
    'withdrawals', coalesce((select jsonb_agg(to_jsonb(x) order by x.unstake_ts desc, x.id desc)
                             from (select * from withdrawals w where w.user_pubkey = p_user order by w.unstake_ts desc, w.id desc limit p_max + 1) x), '[]'::jsonb),
    'adjustments', coalesce((select jsonb_agg(to_jsonb(a) order by a.ts, a.id) from stake_adjustments a where a.user_pubkey = p_user), '[]'::jsonb),
    'events', coalesce((select jsonb_agg(to_jsonb(x) order by x.id desc)
                        from (select * from events e where e.user_pubkey = p_user and e.kind = any (p_kinds) order by e.id desc limit p_max + 1) x), '[]'::jsonb),
    'moves', coalesce((select jsonb_agg(to_jsonb(m) order by m.closed_at asc nulls first, m.ts asc) from move_proposals m where m.user_pubkey = p_user), '[]'::jsonb),
    'newest_swap', (select to_jsonb(s) from swaps s join wallets w on w.pubkey = s.wallet_pubkey
                    where w.user_pubkey = p_user order by s.ts desc limit 1)
  );
$$;

revoke all on function me_rows(text, text[], int) from public, anon, authenticated;
grant execute on function me_rows(text, text[], int) to service_role;
