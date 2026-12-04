-- DZF 提醒 · v0.8.13 修复：库存预警交数据时报「UPDATE requires a WHERE clause」
-- 在 Supabase Dashboard → SQL Editor 里整段执行（重复执行无害）。要先跑过 0015、0016。
--
-- 原因：Supabase 给 API 连接（authenticator 角色）加载了 pg-safeupdate —— 不带 WHERE 的 UPDATE / DELETE 一律报错，
-- 函数里面的语句也算。stock_alert_eval 里给临时表 _sa_eval2 整表算 speed / cover_hit / hit / notify 的四句 UPDATE 没写 WHERE，
-- app 调 stock_alert_apply、改规则、管理员改默认天数都会走到它 → 全部报错（在 SQL Editor 里跑没事，那里不加载 safeupdate）。
-- 修法：这四句加上 `where true`，别的一个字不改（只重建 stock_alert_eval）。0015 里原来那版有同样的问题，0016 已经把它整个换掉了。

create or replace function public.stock_alert_eval(
  p_sys     text,
  p_new     jsonb,
  p_at      timestamptz,
  p_dt      text,
  p_silent  boolean,
  p_force   boolean
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_pos       int;
  v_drop      int;
  v_hits      int;
  v_removed   int;
  v_notified  jsonb;
  v_default   int := coalesce((select cover_default from public.stock_alert_config where id = 1), 7);
begin
  create temp table if not exists _sa_new2 (sku text primary key, cust text, onhand int, out_qty int, other int, q7 int, q30 int) on commit drop;
  create temp table if not exists _sa_eval2 (
    sku text primary key, cust text, onhand int, out_qty int, other int, avail int, gone boolean, prev_avail int, old_kind text,
    q7 int, q30 int, min_qty int, zero_on boolean, cover_lim int, speed bigint, cover_hit boolean, hit boolean, kind text, notify boolean
  ) on commit drop;
  truncate pg_temp._sa_new2, pg_temp._sa_eval2;

  if p_new is null then
    insert into pg_temp._sa_new2 select l.sku, l.cust, l.onhand, l.out_qty, l.other, l.q7, l.q30 from public.stock_levels l where l.sys = p_sys;
  else
    insert into pg_temp._sa_new2 (sku, cust, onhand, out_qty, other, q7, q30)
    select distinct on (x.sku) x.sku, x.cust, x.onhand, x.out_qty, x.other, x.q7, case when x.q7 is null then null else coalesce(x.q30, 0) end
      from (
        select left(trim(e ->> 0), 200) as sku,
               left(trim(coalesce(e ->> 1, '')), 60) as cust,
               public.stock_alert_int(e -> 2) as onhand,
               public.stock_alert_int(e -> 3) as out_qty,
               public.stock_alert_int(e -> 4) as other,
               public.stock_alert_int_or_null(e -> 5) as q7,
               public.stock_alert_int_or_null(e -> 6) as q30,
               ord
          from jsonb_array_elements(p_new) with ordinality as a(e, ord)
         where jsonb_typeof(e) = 'array' and jsonb_typeof(e -> 0) = 'string'
      ) x
     where x.sku <> ''
     order by x.sku, x.ord;
  end if;

  insert into pg_temp._sa_eval2 (sku, cust, onhand, out_qty, other, avail, gone, prev_avail, old_kind, q7, q30)
  select k.sku,
         coalesce(nullif(n.cust, ''), nullif(l.cust, ''), a.cust, ''),
         coalesce(n.onhand, 0), coalesce(n.out_qty, 0), coalesce(n.other, 0),
         coalesce(n.onhand, 0) - coalesce(n.out_qty, 0),
         n.sku is null,
         l.avail,
         a.kind,
         n.q7, n.q30
    from (select sku from pg_temp._sa_new2
          union select sku from public.stock_levels where sys = p_sys
          union select sku from public.stock_alerts where sys = p_sys) k
    left join pg_temp._sa_new2 n on n.sku = k.sku
    left join public.stock_levels l on l.sys = p_sys and l.sku = k.sku
    left join public.stock_alerts a on a.sys = p_sys and a.sku = k.sku;

  -- 看着不对：一下子很多 SKU 变成 0
  select count(*) filter (where prev_avail > 0), count(*) filter (where prev_avail > 0 and avail <= 0)
    into v_pos, v_drop from pg_temp._sa_eval2;
  if p_new is not null and not p_force and v_drop >= 20 and v_drop * 10 >= v_pos * 3 then
    insert into public.stock_alert_sys (sys, held_at, held_dt, held_drop, held_total)
    values (p_sys, p_at, coalesce(p_dt, ''), v_drop, v_pos)
    on conflict (sys) do update set held_at = excluded.held_at, held_dt = excluded.held_dt,
                                    held_drop = excluded.held_drop, held_total = excluded.held_total;
    return jsonb_build_object('held', true, 'drop', v_drop, 'total', v_pos, 'notified', '[]'::jsonb, 'hits', 0, 'removed', 0);
  end if;

  -- 规则：单独设的 SKU 整条优先；再看客户的；都没有 = 只看「变成 0」和默认的够卖天数
  update pg_temp._sa_eval2 e set
    min_qty = case when rs.id is not null then rs.min_qty else rc.min_qty end,
    zero_on = case when rs.id is not null then rs.zero when rc.id is not null then rc.zero else true end,
    cover_lim = case when rs.id is not null then coalesce(rs.cover_days, v_default)
                     when rc.id is not null then coalesce(rc.cover_days, v_default) else v_default end
    from pg_temp._sa_eval2 e2
    left join public.stock_alert_rules rs on rs.sys = p_sys and rs.sku <> '' and rs.sku = e2.sku
    left join public.stock_alert_rules rc on rc.sys = p_sys and rc.sku = '' and e2.cust <> '' and rc.cust = e2.cust
   where e.sku = e2.sku;

  -- 每天出库 × 210 = max(30 × 7 天, 7 × 30 天)；够卖不到 X 天 ⇔ 可用 × 210 < 速度 × X
  update pg_temp._sa_eval2 set speed = case when q7 is null then null else greatest(30::bigint * q7, 7::bigint * coalesce(q30, 0)) end where true;
  update pg_temp._sa_eval2 set cover_hit = coalesce(cover_lim > 0 and speed > 0 and avail::bigint * 210 < speed * cover_lim, false) where true;
  update pg_temp._sa_eval2 set
    hit = (zero_on and avail <= 0 and (coalesce(prev_avail, 0) > 0 or old_kind is not null))
          or (min_qty is not null and avail < min_qty)
          or cover_hit,
    kind = case when avail <= 0 then 'zero' else 'low' end
   where true;
  update pg_temp._sa_eval2 set
    notify = hit and not p_silent and (old_kind is null or (old_kind = 'low' and kind = 'zero'))
   where true;

  delete from public.stock_alerts a using pg_temp._sa_eval2 e
   where a.sys = p_sys and a.sku = e.sku and not e.hit;
  get diagnostics v_removed = row_count;

  insert into public.stock_alerts as a (sys, sku, cust, kind, avail, onhand, out_qty, other, min_qty, prev_avail, gone,
                                        q7, q30, cover_left, cover_days, since, sync_at, notified_at, updated_at)
  select p_sys, e.sku, e.cust, e.kind, e.avail, e.onhand, e.out_qty, e.other, e.min_qty,
         case when p_silent then null else e.prev_avail end, e.gone,
         e.q7, e.q30,
         case when e.speed > 0 then round(greatest(e.avail, 0) * 2100.0 / e.speed) / 10.0 end,
         case when e.cover_lim > 0 then e.cover_lim end,
         now(), case when p_new is null then null else p_at end, case when e.notify then now() end, now()
    from pg_temp._sa_eval2 e
   where e.hit
  on conflict (sys, sku) do update set
    cust = excluded.cust, kind = excluded.kind, avail = excluded.avail, onhand = excluded.onhand,
    out_qty = excluded.out_qty, other = excluded.other, min_qty = excluded.min_qty, gone = excluded.gone,
    q7 = excluded.q7, q30 = excluded.q30, cover_left = excluded.cover_left, cover_days = excluded.cover_days,
    prev_avail = case when excluded.notified_at is not null then excluded.prev_avail else a.prev_avail end,
    sync_at = case when excluded.notified_at is not null then excluded.sync_at else a.sync_at end,
    notified_at = coalesce(excluded.notified_at, a.notified_at),
    updated_at = now();
  get diagnostics v_hits = row_count;

  select coalesce(jsonb_agg(e.sku order by e.sku), '[]'::jsonb) into v_notified from pg_temp._sa_eval2 e where e.notify;

  if p_new is not null then
    delete from public.stock_levels l where l.sys = p_sys and not exists (select 1 from pg_temp._sa_new2 n where n.sku = l.sku);
    insert into public.stock_levels as l (sys, sku, cust, onhand, out_qty, other, q7, q30)
    select p_sys, n.sku, n.cust, n.onhand, n.out_qty, n.other, n.q7, n.q30 from pg_temp._sa_new2 n
    on conflict (sys, sku) do update set cust = excluded.cust, onhand = excluded.onhand, out_qty = excluded.out_qty, other = excluded.other,
      q7 = excluded.q7, q30 = excluded.q30
      where (l.cust, l.onhand, l.out_qty, l.other, l.q7, l.q30) is distinct from
            (excluded.cust, excluded.onhand, excluded.out_qty, excluded.other, excluded.q7, excluded.q30);
    insert into public.stock_alert_sys (sys, sync_at, sync_dt, skus, checked_at, rated)
    values (p_sys, p_at, coalesce(p_dt, ''), (select count(*) from pg_temp._sa_new2), now(),
            exists (select 1 from pg_temp._sa_new2 where q7 is not null))
    on conflict (sys) do update set sync_at = excluded.sync_at, sync_dt = excluded.sync_dt, skus = excluded.skus, rated = excluded.rated,
      checked_at = excluded.checked_at, held_at = null, held_dt = '', held_drop = null, held_total = null;
  end if;

  return jsonb_build_object('held', false, 'notified', v_notified, 'hits', v_hits, 'removed', v_removed, 'drop', v_drop, 'total', v_pos);
end $$;

revoke all on function public.stock_alert_eval(text, jsonb, timestamptz, text, boolean, boolean) from public, anon, authenticated;
