-- DZF 提醒 · v0.8.13：库存预警加「够卖不到 X 天」（按动销）
-- 在 Supabase Dashboard → SQL Editor 里整段执行（重复执行无害）。要先跑过 0015_stock_alerts.sql。
--
-- 动销从哪来：SKU 工具的同步书签读完批次库存，顺便读 WMS「报表管理 → SKU动销率」（每个 SKU 最近 7 / 30 天出库数），
--   主站 /api/stock?levels=1 每行多带 [7 天出库, 30 天出库]；那个系统这次同步没读到报表就不带（= 不知道，不按天数算）。
-- 规则：
--   每天出库 = max(7 天出库 ÷ 7, 30 天出库 ÷ 30)（取快的：最近突然卖快了也能发现）；够卖天数 = 可用 ÷ 每天出库。
--   够卖不到 X 天 → 预警（和「低于 N 件」一样算「库存紧张」，可用 ≤ 0 的算缺货）。没有出库的不算。
--   X：设置里一个默认值（stock_alert_config.cover_default，默认 7 天，0 = 都不按天数），
--      客户 / SKU 规则里可以单独改（stock_alert_rules.cover_days：空 = 跟默认，0 = 这个客户 / SKU 不按天数）。
--   为了 SQL 和 app 里算得一模一样，比较用整数：可用 × 210 < max(30 × 7 天出库, 7 × 30 天出库) × X。
-- 「以后不提醒」= 规则里 N 空、变成 0 关、天数 0。
-- 0.8.12 的 app 还能照常用（交数据时不带动销 = 这一次不按天数算；改规则不动天数）。大家更新到 0.8.13。

alter table public.stock_alert_config add column if not exists cover_default int not null default 7;
alter table public.stock_alert_rules  add column if not exists cover_days int;
alter table public.stock_levels       add column if not exists q7 int;
alter table public.stock_levels       add column if not exists q30 int;
alter table public.stock_alerts       add column if not exists q7 int;
alter table public.stock_alerts       add column if not exists q30 int;
alter table public.stock_alerts       add column if not exists cover_left numeric(9, 1);   -- 够卖几天（没有出库 / 不知道 = 空）
alter table public.stock_alerts       add column if not exists cover_days int;             -- 这条预警按的 X（不按天数 = 空）
alter table public.stock_alert_sys    add column if not exists rated boolean;              -- 处理的那次同步带没带动销

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'stock_alert_config_cover_check') then
    alter table public.stock_alert_config add constraint stock_alert_config_cover_check check (cover_default between 0 and 365);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'stock_alert_rules_cover_check') then
    alter table public.stock_alert_rules add constraint stock_alert_rules_cover_check check (cover_days is null or cover_days between 0 and 365);
  end if;
end $$;

-- 件数（可以是空）：数字或数字字符串 → int；别的（没带）= 空
create or replace function public.stock_alert_int_or_null(v jsonb) returns int
language sql immutable as $$
  select case when jsonb_typeof(v) in ('number', 'string') and (v #>> '{}') ~ '^\s*-?[0-9]{1,12}(\.[0-9]+)?\s*$'
              then greatest(0, public.stock_alert_int(v)) end;
$$;

-- ---------------------------------------------------------------------------
-- 算一个系统（同 0015，多了动销和够卖天数）
-- ---------------------------------------------------------------------------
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
  update pg_temp._sa_eval2 set speed = case when q7 is null then null else greatest(30::bigint * q7, 7::bigint * coalesce(q30, 0)) end;
  update pg_temp._sa_eval2 set cover_hit = coalesce(cover_lim > 0 and speed > 0 and avail::bigint * 210 < speed * cover_lim, false);
  update pg_temp._sa_eval2 set
    hit = (zero_on and avail <= 0 and (coalesce(prev_avail, 0) > 0 or old_kind is not null))
          or (min_qty is not null and avail < min_qty)
          or cover_hit,
    kind = case when avail <= 0 then 'zero' else 'low' end;
  update pg_temp._sa_eval2 set
    notify = hit and not p_silent and (old_kind is null or (old_kind = 'low' and kind = 'zero'));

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

-- ---------------------------------------------------------------------------
-- 建预警提醒（同 0015；「低于下限」改叫「库存紧张」，写上够卖几天、7 天出库）
-- ---------------------------------------------------------------------------
create or replace function public.stock_alert_remind(p_keys jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_team    uuid;
  v_by      uuid;
  v_id      uuid;
  v_zero    int;
  v_low     int;
  v_total   int;
  v_title   text;
  v_title_de text;
  v_zh      text := '';
  v_de      text := '';
  v_n       int := 0;
  r         record;
  v_last    text := '';
  v_minhit  boolean;
  v_covhit  boolean;
  c_max     constant int := 60;      -- 备注里最多列这么多个，其余看预警页
begin
  if p_keys is null or jsonb_array_length(p_keys) = 0 then
    return null;
  end if;
  select c.team_id, c.updated_by into v_team, v_by from public.stock_alert_config c where c.id = 1;
  if v_team is null or not exists (select 1 from public.teams t where t.id = v_team) then
    return null;
  end if;
  if v_by is null or not exists (select 1 from public.profiles p where p.id = v_by and p.active) then
    v_by := auth.uid();
  end if;
  if v_by is null then
    return null;
  end if;

  create temp table if not exists _sa_keys (sys text, sku text, primary key (sys, sku)) on commit drop;
  truncate pg_temp._sa_keys;
  insert into pg_temp._sa_keys select distinct k ->> 'sys', k ->> 'sku' from jsonb_array_elements(p_keys) k
   where k ->> 'sys' is not null and k ->> 'sku' is not null on conflict do nothing;

  select count(*) filter (where a.kind = 'zero'), count(*) filter (where a.kind = 'low'), count(*)
    into v_zero, v_low, v_total
    from public.stock_alerts a join pg_temp._sa_keys k on k.sys = a.sys and k.sku = a.sku;
  if v_total = 0 then
    return null;
  end if;

  v_title := '库存预警：' || concat_ws('、',
    case when v_zero > 0 then v_zero || ' 个 SKU 缺货' end,
    case when v_low > 0 then v_low || case when v_zero > 0 then ' 个' else ' 个 SKU ' end || '库存紧张' end);
  v_title_de := 'Bestandswarnung: ' || concat_ws(', ',
    case when v_zero > 0 then v_zero || ' SKU ausverkauft' end,
    case when v_low > 0 then v_low || ' SKU knapp' end);

  for r in
    select a.* from public.stock_alerts a join pg_temp._sa_keys k on k.sys = a.sys and k.sku = a.sku
     order by case a.kind when 'zero' then 0 else 1 end, a.sys, a.cust, a.sku
  loop
    v_n := v_n + 1;
    exit when v_n > c_max;
    if r.kind <> v_last then
      v_zh := v_zh || case when v_zh = '' then '' else E'\n' end || case r.kind when 'zero' then '缺货（可用 0）：' else '库存紧张：' end;
      v_de := v_de || case when v_de = '' then '' else E'\n' end || case r.kind when 'zero' then 'Ausverkauft (verfügbar 0):' else 'Bestand knapp:' end;
      v_last := r.kind;
    end if;
    v_minhit := r.kind = 'low' and r.min_qty is not null and r.avail < r.min_qty;
    v_covhit := r.kind = 'low' and r.cover_days is not null and r.cover_left is not null and r.cover_left < r.cover_days;
    v_zh := v_zh || E'\n· ' || case r.sys when 'B3' then '盘古' when 'HP' then '海派' else r.sys end || ' · ' || r.sku || case when r.cust <> '' then '（' || r.cust || '）' else '' end
      || case when r.kind = 'low' then ' 可用 ' || r.avail || case when v_minhit then ' < ' || r.min_qty else '' end
              when r.avail < 0 then ' 可用 ' || r.avail else '' end
      || case when v_covhit then '，够卖 ' || r.cover_left || ' 天（< ' || r.cover_days || '）' else '' end
      || case when r.q7 > 0 then '，7 天出库 ' || r.q7 else '' end
      || case when r.prev_avail is not null then '，之前 ' || r.prev_avail else '' end
      || case when r.out_qty > 0 then '，待出 ' || r.out_qty else '' end
      || case when r.other > 0 then '，暂存 / 不良 ' || r.other else '' end;
    v_de := v_de || E'\n· ' || case r.sys when 'B3' then 'teknihall' when 'HP' then 'Happie' else r.sys end || ' · ' || r.sku || case when r.cust <> '' then ' (' || r.cust || ')' else '' end
      || case when r.kind = 'low' then ' verfügbar ' || r.avail || case when v_minhit then ' < ' || r.min_qty else '' end
              when r.avail < 0 then ' verfügbar ' || r.avail else '' end
      || case when v_covhit then ', reicht ' || r.cover_left || ' Tage (< ' || r.cover_days || ')' else '' end
      || case when r.q7 > 0 then ', 7 Tage Ausgang ' || r.q7 else '' end
      || case when r.prev_avail is not null then ', vorher ' || r.prev_avail else '' end
      || case when r.out_qty > 0 then ', reserviert ' || r.out_qty else '' end
      || case when r.other > 0 then ', Zwischenlager / defekt ' || r.other else '' end;
  end loop;
  if v_total > c_max then
    v_zh := v_zh || E'\n…还有 ' || (v_total - c_max) || ' 个';
    v_de := v_de || E'\n… und ' || (v_total - c_max) || ' weitere';
  end if;
  v_zh := v_zh || E'\n\n全部预警、设规则：仓库 → 预警';
  v_de := v_de || E'\n\nAlle Warnungen und Regeln: Lager → Warnungen';

  v_id := gen_random_uuid();
  insert into public.reminders (id, title, notes, title_de, notes_de, due_at, tz, rrule, skip_holidays, remind_before_min,
                                overdue_repeat_min, priority, visibility, team_id, created_by, link, completion_mode, source, source_key)
  values (v_id, v_title, v_zh, v_title_de, v_de, now(), 'Europe/Berlin', null, false, 0,
          60, case when v_zero > 0 then 'high' else 'medium' end, 'team', v_team, v_by, '', 'any', 'stock', 'alert:' || v_id);
  insert into public.reminder_assignees (reminder_id, team_id) values (v_id, v_team);
  update public.stock_alerts a set reminder_id = v_id
    from pg_temp._sa_keys k where k.sys = a.sys and k.sku = a.sku;
  return v_id;
end $$;

-- ---------------------------------------------------------------------------
-- 规则：多了 p_cover（够卖不到几天）。空 = 不改（新规则 = 跟默认）；-1 = 跟默认；0 = 不按天数；1–365 = 天数
-- （0.8.12 的 app 不带这个参数，改规则时天数不动）
-- ---------------------------------------------------------------------------
drop function if exists public.stock_alert_rule_save(text, text, text, int, boolean, text);
create or replace function public.stock_alert_rule_save(
  p_sys   text,
  p_cust  text,
  p_sku   text,
  p_min   int,
  p_zero  boolean,
  p_name  text default null,
  p_cover int default null
) returns public.stock_alert_rules
language plpgsql security definer set search_path = public as $$
declare
  v       public.stock_alert_rules;
  v_cust  text := left(trim(coalesce(p_cust, '')), 60);
  v_sku   text := left(trim(coalesce(p_sku, '')), 200);
  v_name  text := left(trim(coalesce(p_name, (select name from public.profiles where id = auth.uid()), '')), 60);
  v_keep  boolean := p_cover is null;
  v_cover int := case when p_cover is null or p_cover = -1 then null else p_cover end;
begin
  if not public.is_active() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_sys is null or p_sys not in ('B3', 'DECGN', 'HP', 'DZF') or (v_cust = '' and v_sku = '')
     or (p_min is not null and (p_min < 1 or p_min > 1000000))
     or (p_cover is not null and (p_cover < -1 or p_cover > 365)) then
    raise exception 'bad rule' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('dzf.stock_alert'));
  if v_sku = '' then
    insert into public.stock_alert_rules as r (sys, cust, sku, min_qty, zero, cover_days, updated_by, updated_by_name, updated_at)
    values (p_sys, v_cust, '', p_min, coalesce(p_zero, true), v_cover, auth.uid(), v_name, now())
    on conflict (sys, cust) where sku = '' do update set min_qty = excluded.min_qty, zero = excluded.zero,
      cover_days = case when v_keep then r.cover_days else excluded.cover_days end,
      updated_by = excluded.updated_by, updated_by_name = excluded.updated_by_name, updated_at = now()
    returning r.* into v;
  else
    if v_cust = '' then
      v_cust := coalesce((select cust from public.stock_levels where sys = p_sys and sku = v_sku),
                         (select cust from public.stock_alerts where sys = p_sys and sku = v_sku), '');
    end if;
    insert into public.stock_alert_rules as r (sys, cust, sku, min_qty, zero, cover_days, updated_by, updated_by_name, updated_at)
    values (p_sys, v_cust, v_sku, p_min, coalesce(p_zero, true), v_cover, auth.uid(), v_name, now())
    on conflict (sys, sku) where sku <> '' do update set cust = excluded.cust, min_qty = excluded.min_qty, zero = excluded.zero,
      cover_days = case when v_keep then r.cover_days else excluded.cover_days end,
      updated_by = excluded.updated_by, updated_by_name = excluded.updated_by_name, updated_at = now()
    returning r.* into v;
  end if;
  perform public.stock_alert_eval(p_sys, null, null, null, true, true);
  return v;
end $$;

-- 默认够卖天数（管理员）：0 = 都不按天数；改完四个系统都重新算（不建提醒）
create or replace function public.stock_alert_set_cover(p_days int) returns public.stock_alert_config
language plpgsql security definer set search_path = public as $$
declare
  v public.stock_alert_config;
  s text;
begin
  if not public.is_admin() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_days is null or p_days < 0 or p_days > 365 then
    raise exception 'bad days' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('dzf.stock_alert'));
  update public.stock_alert_config set cover_default = p_days, updated_at = now() where id = 1 returning * into v;
  foreach s in array array['B3', 'DECGN', 'HP', 'DZF'] loop
    perform public.stock_alert_eval(s, null, null, null, true, true);
  end loop;
  return v;
end $$;

revoke all on function public.stock_alert_eval(text, jsonb, timestamptz, text, boolean, boolean) from public, anon, authenticated;
revoke all on function public.stock_alert_remind(jsonb) from public, anon, authenticated;
revoke all on function public.stock_alert_rule_save(text, text, text, int, boolean, text, int) from public, anon;
revoke all on function public.stock_alert_set_cover(int) from public, anon;
grant execute on function public.stock_alert_rule_save(text, text, text, int, boolean, text, int) to authenticated;
grant execute on function public.stock_alert_set_cover(int) to authenticated;
