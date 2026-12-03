-- DZF 提醒 · v0.8.12：库存预警（「仓库」→「预警」）
-- 在 Supabase Dashboard → SQL Editor 里整段执行（重复执行无害）。全是新对象，不改旧表 / 旧函数。
--
-- 数据从哪来：SKU 工具每次有人点「同步库存」，四个系统（B3 / DECGN / 海派 / DZF）的库存就更新。
--   app 每 10 分钟（窗口回到前台时也会）问一次 SKU 工具 /api/stock?levels=1&v=<上次处理过的数据的 md5>：
--   没变 → 什么都不做；变了 → 把每个系统每个 SKU 的合计交给 stock_alert_apply()。
--   谁的 app 开着都行（已激活的成员），同一次同步只处理一次：按 SKU 工具记的各系统同步时间，晚于上次处理过的才算。
--
-- 可用 = 在库 − 待出，只算良品（暂存、不良品不算），一个系统里同一个 SKU 所有库位加起来。
-- WMS 里批次清零的 SKU 不会出现在数据里 → 按「没有 = 0」算。
--
-- 规则（stock_alert_rules）：
--   - 从有货变成 0：可用从 > 0 变成 ≤ 0（包括这个 SKU 在系统里没了）。没设规则的客户默认开着。
--   - 低于 N 件：按客户设 N；个别 SKU 可以单独设，单独设的整条优先于客户的。可用 < N 就预警（N 没设 = 不按件数）。
--   - 「以后不提醒」= 给这个 SKU 单独设一条两样都关的规则。
-- 预警（stock_alerts，每个系统每个 SKU 最多一条）：
--   - 新出现的（或者从「低于 N」变成 0 的）一次同步合起来建一条提醒，派给设置里选的班组（没选班组 = 只列在预警页上）。
--   - 没补货之前不会再提醒；可用补回 ≥ N（没设 N 的：> 0）就自动从预警里去掉。
--   - 改规则只重新算一遍预警页，不建提醒（不然改个数字就弹一堆）。
--   - 某个系统第一次处理（刚开这个功能）：只当底数，不算「变成 0」。
--   - 一次同步里一下子很多 SKU 变成 0（≥ 20 个且 ≥ 原来有货的 30%）：多半是同步没读全，这次先不算，预警页上提示；
--     管理员可以「照样算」，或者等下一次同步（下一次会和上次正常的数比）。
-- 权限：看 —— 已激活的成员；改规则 —— 已激活的成员；选班组、「照样算」—— 管理员。表上没有写策略，只能走函数。

-- ---------------------------------------------------------------------------
-- 表
-- ---------------------------------------------------------------------------
create table if not exists public.stock_alert_config (
  id          int primary key default 1 check (id = 1),
  team_id     uuid references public.teams(id) on delete set null,     -- 预警提醒派给哪个班组；空 = 不建提醒
  md5         text not null default '',                                 -- 最近一次处理过的 SKU 工具数据
  updated_by  uuid references public.profiles(id) on delete set null,   -- 谁选的班组（预警提醒记在他名下）
  updated_at  timestamptz not null default now()
);
insert into public.stock_alert_config (id) values (1) on conflict (id) do nothing;

create table if not exists public.stock_alert_rules (
  id               uuid primary key default gen_random_uuid(),
  sys              text not null check (sys in ('B3', 'DECGN', 'HP', 'DZF')),
  cust             text not null default '',          -- 客户代码
  sku              text not null default '',          -- 空 = 这个客户的所有 SKU；不空 = 单独设的这个 SKU
  min_qty          int check (min_qty is null or min_qty between 1 and 1000000),   -- 可用 < N 预警；空 = 不按件数
  zero             boolean not null default true,     -- 从有货变成 0 预警
  updated_by       uuid references public.profiles(id) on delete set null,
  updated_by_name  text not null default '',
  updated_at       timestamptz not null default now(),
  check (cust <> '' or sku <> '')
);
create unique index if not exists stock_alert_rules_cust on public.stock_alert_rules (sys, cust) where sku = '';
create unique index if not exists stock_alert_rules_sku on public.stock_alert_rules (sys, sku) where sku <> '';

-- 上次处理过的各系统库存（每个系统每个 SKU 一行；没货的不留）
create table if not exists public.stock_levels (
  sys      text not null,
  sku      text not null,
  cust     text not null default '',
  onhand   int not null default 0,        -- 在库（良品）
  out_qty  int not null default 0,        -- 待出（良品）
  other    int not null default 0,        -- 暂存 + 不良品的在库（只做提示）
  avail    int generated always as (onhand - out_qty) stored,
  primary key (sys, sku)
);

-- 各系统处理到哪次同步了
create table if not exists public.stock_alert_sys (
  sys         text primary key check (sys in ('B3', 'DECGN', 'HP', 'DZF')),
  sync_at     timestamptz,                -- 处理过的那次同步（SKU 工具收到数据的时间）
  sync_dt     text not null default '',   -- 那次同步在点书签的电脑上的时间（显示用）
  skus        int not null default 0,     -- 那次有货的 SKU 数
  checked_at  timestamptz,                -- 什么时候处理的
  held_at     timestamptz,                -- 看着不对、先没算的那次同步
  held_dt     text not null default '',
  held_drop   int,                        -- 那次一下子变成 0 的 SKU 数 / 原来有货的 SKU 数
  held_total  int
);

create table if not exists public.stock_alerts (
  sys          text not null,
  sku          text not null,
  cust         text not null default '',
  kind         text not null check (kind in ('zero', 'low')),   -- zero = 可用 ≤ 0；low = 低于 N
  avail        int not null,
  onhand       int not null default 0,
  out_qty      int not null default 0,
  other        int not null default 0,
  min_qty      int,                       -- 当时的 N
  prev_avail   int,                       -- 出预警前的可用（「之前 5 件」）；底数 / 改规则算出来的没有
  gone         boolean not null default false,   -- 系统里已经没有这个 SKU 的库存了
  since        timestamptz not null default now(),
  sync_at      timestamptz,               -- 哪次同步发现的
  notified_at  timestamptz,               -- 建提醒的时间（改规则算出来的没有）
  reminder_id  uuid references public.reminders(id) on delete set null,
  updated_at   timestamptz not null default now(),
  primary key (sys, sku)
);
create index if not exists stock_alerts_reminder_idx on public.stock_alerts (reminder_id);

alter table public.stock_alert_config enable row level security;
alter table public.stock_alert_rules  enable row level security;
alter table public.stock_levels       enable row level security;
alter table public.stock_alert_sys    enable row level security;
alter table public.stock_alerts       enable row level security;

drop policy if exists stock_alert_config_select on public.stock_alert_config;
create policy stock_alert_config_select on public.stock_alert_config for select to authenticated using (public.is_active());
drop policy if exists stock_alert_rules_select on public.stock_alert_rules;
create policy stock_alert_rules_select on public.stock_alert_rules for select to authenticated using (public.is_active());
drop policy if exists stock_levels_select on public.stock_levels;
create policy stock_levels_select on public.stock_levels for select to authenticated using (public.is_active());
drop policy if exists stock_alert_sys_select on public.stock_alert_sys;
create policy stock_alert_sys_select on public.stock_alert_sys for select to authenticated using (public.is_active());
drop policy if exists stock_alerts_select on public.stock_alerts;
create policy stock_alerts_select on public.stock_alerts for select to authenticated using (public.is_active());
-- 没有 insert / update / delete 策略：只能走下面的函数

-- ---------------------------------------------------------------------------
-- 小工具（内部用）
-- ---------------------------------------------------------------------------
-- JSON 里的件数 → int（数字或数字字符串；别的当 0）
create or replace function public.stock_alert_int(v jsonb) returns int
language sql immutable as $$
  select case
    when jsonb_typeof(v) = 'number' then greatest(-1000000000, least(1000000000, round((v #>> '{}')::numeric)))::int
    when jsonb_typeof(v) = 'string' and (v #>> '{}') ~ '^\s*-?[0-9]{1,12}(\.[0-9]+)?\s*$'
      then greatest(-1000000000, least(1000000000, round(trim(v #>> '{}')::numeric)))::int
    else 0 end;
$$;

-- SKU 工具的同步时间 → timestamptz；认不出、或者比现在晚 10 分钟以上的不认（不然一个假时间会让以后的同步都被当成「旧的」）
create or replace function public.stock_alert_ts(v text) returns timestamptz
language plpgsql stable as $$
declare
  t timestamptz;
begin
  if v is null or v !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$' then
    return null;
  end if;
  t := v::timestamptz;
  if t > now() + interval '10 minutes' then
    return null;
  end if;
  return t;
exception when others then
  return null;
end $$;

-- ---------------------------------------------------------------------------
-- 算一个系统（内部用，不给 app 直接调）
--   p_new   这次的合计 [[SKU, 客户, 在库, 待出, 别的类型], …]；null = 不换数据，按存着的重新算（改规则之后）
--   p_silent  不建提醒（第一次处理当底数、改规则重新算）
--   p_force   看着不对也照样算
-- 返回 {held: true/false, notified: [SKU…], hits: n, removed: n, drop: n, total: n}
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
begin
  create temp table if not exists _sa_new (sku text primary key, cust text, onhand int, out_qty int, other int) on commit drop;
  create temp table if not exists _sa_eval (
    sku text primary key, cust text, onhand int, out_qty int, other int, avail int, gone boolean, prev_avail int, old_kind text,
    min_qty int, zero_on boolean, hit boolean, kind text, notify boolean
  ) on commit drop;
  truncate pg_temp._sa_new, pg_temp._sa_eval;

  if p_new is null then
    insert into pg_temp._sa_new select l.sku, l.cust, l.onhand, l.out_qty, l.other from public.stock_levels l where l.sys = p_sys;
  else
    insert into pg_temp._sa_new (sku, cust, onhand, out_qty, other)
    select distinct on (x.sku) x.sku, x.cust, x.onhand, x.out_qty, x.other
      from (
        select left(trim(e ->> 0), 200) as sku,
               left(trim(coalesce(e ->> 1, '')), 60) as cust,
               public.stock_alert_int(e -> 2) as onhand,
               public.stock_alert_int(e -> 3) as out_qty,
               public.stock_alert_int(e -> 4) as other,
               ord
          from jsonb_array_elements(p_new) with ordinality as a(e, ord)
         where jsonb_typeof(e) = 'array' and jsonb_typeof(e -> 0) = 'string'
      ) x
     where x.sku <> ''
     order by x.sku, x.ord;
  end if;

  -- 这次的 / 上次的 / 已有的预警，合起来逐个 SKU 看
  insert into pg_temp._sa_eval (sku, cust, onhand, out_qty, other, avail, gone, prev_avail, old_kind)
  select k.sku,
         coalesce(nullif(n.cust, ''), nullif(l.cust, ''), a.cust, ''),
         coalesce(n.onhand, 0), coalesce(n.out_qty, 0), coalesce(n.other, 0),
         coalesce(n.onhand, 0) - coalesce(n.out_qty, 0),
         n.sku is null,
         l.avail,
         a.kind
    from (select sku from pg_temp._sa_new
          union select sku from public.stock_levels where sys = p_sys
          union select sku from public.stock_alerts where sys = p_sys) k
    left join pg_temp._sa_new n on n.sku = k.sku
    left join public.stock_levels l on l.sys = p_sys and l.sku = k.sku
    left join public.stock_alerts a on a.sys = p_sys and a.sku = k.sku;

  -- 看着不对：一下子很多 SKU 变成 0
  select count(*) filter (where prev_avail > 0), count(*) filter (where prev_avail > 0 and avail <= 0)
    into v_pos, v_drop from pg_temp._sa_eval;
  if p_new is not null and not p_force and v_drop >= 20 and v_drop * 10 >= v_pos * 3 then
    insert into public.stock_alert_sys (sys, held_at, held_dt, held_drop, held_total)
    values (p_sys, p_at, coalesce(p_dt, ''), v_drop, v_pos)
    on conflict (sys) do update set held_at = excluded.held_at, held_dt = excluded.held_dt,
                                    held_drop = excluded.held_drop, held_total = excluded.held_total;
    return jsonb_build_object('held', true, 'drop', v_drop, 'total', v_pos, 'notified', '[]'::jsonb, 'hits', 0, 'removed', 0);
  end if;

  -- 规则：单独设的 SKU 整条优先；再看客户的；都没有 = 只看「变成 0」
  update pg_temp._sa_eval e set
    min_qty = case when rs.id is not null then rs.min_qty else rc.min_qty end,
    zero_on = case when rs.id is not null then rs.zero when rc.id is not null then rc.zero else true end
    from pg_temp._sa_eval e2
    left join public.stock_alert_rules rs on rs.sys = p_sys and rs.sku <> '' and rs.sku = e2.sku
    left join public.stock_alert_rules rc on rc.sys = p_sys and rc.sku = '' and e2.cust <> '' and rc.cust = e2.cust
   where e.sku = e2.sku;

  update pg_temp._sa_eval set
    hit = (zero_on and avail <= 0 and (coalesce(prev_avail, 0) > 0 or old_kind is not null))
          or (min_qty is not null and avail < min_qty),
    kind = case when avail <= 0 then 'zero' else 'low' end;
  update pg_temp._sa_eval set
    notify = hit and not p_silent and (old_kind is null or (old_kind = 'low' and kind = 'zero'));

  delete from public.stock_alerts a using pg_temp._sa_eval e
   where a.sys = p_sys and a.sku = e.sku and not e.hit;
  get diagnostics v_removed = row_count;

  insert into public.stock_alerts as a (sys, sku, cust, kind, avail, onhand, out_qty, other, min_qty, prev_avail, gone,
                                        since, sync_at, notified_at, updated_at)
  select p_sys, e.sku, e.cust, e.kind, e.avail, e.onhand, e.out_qty, e.other, e.min_qty,
         case when p_silent then null else e.prev_avail end, e.gone,
         now(), case when p_new is null then null else p_at end, case when e.notify then now() end, now()
    from pg_temp._sa_eval e
   where e.hit
  on conflict (sys, sku) do update set
    cust = excluded.cust, kind = excluded.kind, avail = excluded.avail, onhand = excluded.onhand,
    out_qty = excluded.out_qty, other = excluded.other, min_qty = excluded.min_qty, gone = excluded.gone,
    prev_avail = case when excluded.notified_at is not null then excluded.prev_avail else a.prev_avail end,
    sync_at = case when excluded.notified_at is not null then excluded.sync_at else a.sync_at end,
    notified_at = coalesce(excluded.notified_at, a.notified_at),
    updated_at = now();
  get diagnostics v_hits = row_count;

  select coalesce(jsonb_agg(e.sku order by e.sku), '[]'::jsonb) into v_notified from pg_temp._sa_eval e where e.notify;

  if p_new is not null then
    delete from public.stock_levels l where l.sys = p_sys and not exists (select 1 from pg_temp._sa_new n where n.sku = l.sku);
    insert into public.stock_levels as l (sys, sku, cust, onhand, out_qty, other)
    select p_sys, n.sku, n.cust, n.onhand, n.out_qty, n.other from pg_temp._sa_new n
    on conflict (sys, sku) do update set cust = excluded.cust, onhand = excluded.onhand, out_qty = excluded.out_qty, other = excluded.other
      where (l.cust, l.onhand, l.out_qty, l.other) is distinct from (excluded.cust, excluded.onhand, excluded.out_qty, excluded.other);
    insert into public.stock_alert_sys (sys, sync_at, sync_dt, skus, checked_at)
    values (p_sys, p_at, coalesce(p_dt, ''), (select count(*) from pg_temp._sa_new), now())
    on conflict (sys) do update set sync_at = excluded.sync_at, sync_dt = excluded.sync_dt, skus = excluded.skus,
      checked_at = excluded.checked_at, held_at = null, held_dt = '', held_drop = null, held_total = null;
  end if;

  return jsonb_build_object('held', false, 'notified', v_notified, 'hits', v_hits, 'removed', v_removed, 'drop', v_drop, 'total', v_pos);
end $$;

-- ---------------------------------------------------------------------------
-- 建预警提醒（内部用）：p_keys = [{sys, sku}, …]（这次新出现 / 变成 0 的）→ 一条提醒派给班组；返回提醒 id（没班组 = null）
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
    case when v_low > 0 then v_low || case when v_zero > 0 then ' 个' else ' 个 SKU ' end || '低于下限' end);
  v_title_de := 'Bestandswarnung: ' || concat_ws(', ',
    case when v_zero > 0 then v_zero || ' SKU ausverkauft' end,
    case when v_low > 0 then v_low || ' SKU unter Mindestbestand' end);

  for r in
    select a.* from public.stock_alerts a join pg_temp._sa_keys k on k.sys = a.sys and k.sku = a.sku
     order by case a.kind when 'zero' then 0 else 1 end, a.sys, a.cust, a.sku
  loop
    v_n := v_n + 1;
    exit when v_n > c_max;
    if r.kind <> v_last then
      v_zh := v_zh || case when v_zh = '' then '' else E'\n' end || case r.kind when 'zero' then '缺货（可用 0）：' else '低于下限：' end;
      v_de := v_de || case when v_de = '' then '' else E'\n' end || case r.kind when 'zero' then 'Ausverkauft (verfügbar 0):' else 'Unter Mindestbestand:' end;
      v_last := r.kind;
    end if;
    v_zh := v_zh || E'\n· ' || case r.sys when 'B3' then '盘古' when 'HP' then '海派' else r.sys end || ' · ' || r.sku || case when r.cust <> '' then '（' || r.cust || '）' else '' end
      || case when r.kind = 'low' then ' 可用 ' || r.avail || ' < ' || r.min_qty
              when r.avail < 0 then ' 可用 ' || r.avail else '' end
      || case when r.prev_avail is not null then '，之前 ' || r.prev_avail else '' end
      || case when r.out_qty > 0 then '，待出 ' || r.out_qty else '' end
      || case when r.other > 0 then '，暂存 / 不良 ' || r.other else '' end;
    v_de := v_de || E'\n· ' || case r.sys when 'B3' then 'teknihall' when 'HP' then 'Happie' else r.sys end || ' · ' || r.sku || case when r.cust <> '' then ' (' || r.cust || ')' else '' end
      || case when r.kind = 'low' then ' verfügbar ' || r.avail || ' < ' || r.min_qty
              when r.avail < 0 then ' verfügbar ' || r.avail else '' end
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
-- app 调：交这次的数据
--   p_md5     SKU 工具数据的 md5（处理完记下来，app 下次拿它问「有没有新数据」）
--   p_sync    SKU 工具的各系统同步时间 {B3: {at, dt, …}, …}
--   p_levels  {B3: [[SKU, 客户, 在库, 待出, 别的类型], …], …}
--   p_force   管理员「照样算」的系统，如 {B3}
-- 返回 {done: [处理了的系统], held: [看着不对没算的], need: [该处理却没给数据的], notified: 新预警数, reminder: 提醒 id}
-- ---------------------------------------------------------------------------
create or replace function public.stock_alert_apply(
  p_md5     text,
  p_sync    jsonb,
  p_levels  jsonb,
  p_force   text[] default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s         text;
  v_at      timestamptz;
  v_dt      text;
  v_st      public.stock_alert_sys;
  v_exists  boolean;
  v_found   boolean;
  v_force   text[] := case when public.is_admin() then coalesce(p_force, '{}') else '{}' end;
  v_r       jsonb;
  v_done    text[] := '{}';
  v_held    text[] := '{}';
  v_need    text[] := '{}';
  v_keys    jsonb := '[]'::jsonb;
  v_rid     uuid;
begin
  if not public.is_active() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_md5 is null or p_md5 !~ '^[0-9a-f]{32}$' or p_sync is null or jsonb_typeof(p_sync) <> 'object'
     or (p_levels is not null and jsonb_typeof(p_levels) <> 'object') then
    raise exception 'bad input' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('dzf.stock_alert'));
  perform 1 from public.stock_alert_config where id = 1 for update;

  foreach s in array array['B3', 'DECGN', 'HP', 'DZF'] loop
    v_at := public.stock_alert_ts(p_sync -> s ->> 'at');
    continue when v_at is null;
    v_dt := left(coalesce(p_sync -> s ->> 'dt', ''), 40);
    select * into v_st from public.stock_alert_sys where sys = s;
    v_exists := found;
    v_found := v_exists and v_st.sync_at is not null;                    -- 处理过这个系统（不是第一次）
    continue when v_found and v_at <= v_st.sync_at;                      -- 这次同步处理过了
    if v_exists and v_st.held_at = v_at and not (s = any(v_force)) then  -- 这次同步看着不对，还在等
      v_held := v_held || s;
      continue;
    end if;
    if p_levels is null or coalesce(jsonb_typeof(p_levels -> s), '') <> 'array' then
      v_need := v_need || s;
      continue;
    end if;
    if jsonb_array_length(p_levels -> s) > 50000 then
      raise exception 'too many rows for %', s using errcode = '22023';
    end if;
    v_r := public.stock_alert_eval(s, p_levels -> s, v_at, v_dt, not v_found, s = any(v_force));
    if (v_r ->> 'held')::boolean then
      v_held := v_held || s;
    else
      v_done := v_done || s;
      select v_keys || coalesce(jsonb_agg(jsonb_build_object('sys', s, 'sku', k)), '[]'::jsonb)
        into v_keys from jsonb_array_elements_text(v_r -> 'notified') k;
    end if;
  end loop;

  if cardinality(v_need) = 0 then
    update public.stock_alert_config set md5 = p_md5 where id = 1;
  end if;
  if jsonb_array_length(v_keys) > 0 then
    v_rid := public.stock_alert_remind(v_keys);
  end if;
  return jsonb_build_object('done', to_jsonb(v_done), 'held', to_jsonb(v_held), 'need', to_jsonb(v_need),
                            'notified', jsonb_array_length(v_keys), 'reminder', v_rid);
end $$;

-- ---------------------------------------------------------------------------
-- 规则：加 / 改（p_id 空 = 新的；同一个客户 / SKU 已经有就改那条）、删。改完把这个系统重新算一遍（不建提醒）。
-- ---------------------------------------------------------------------------
create or replace function public.stock_alert_rule_save(
  p_sys   text,
  p_cust  text,
  p_sku   text,
  p_min   int,
  p_zero  boolean,
  p_name  text default null
) returns public.stock_alert_rules
language plpgsql security definer set search_path = public as $$
declare
  v       public.stock_alert_rules;
  v_cust  text := left(trim(coalesce(p_cust, '')), 60);
  v_sku   text := left(trim(coalesce(p_sku, '')), 200);
  v_name  text := left(trim(coalesce(p_name, (select name from public.profiles where id = auth.uid()), '')), 60);
begin
  if not public.is_active() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_sys is null or p_sys not in ('B3', 'DECGN', 'HP', 'DZF') or (v_cust = '' and v_sku = '')
     or (p_min is not null and (p_min < 1 or p_min > 1000000)) then
    raise exception 'bad rule' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('dzf.stock_alert'));
  if v_sku = '' then
    insert into public.stock_alert_rules as r (sys, cust, sku, min_qty, zero, updated_by, updated_by_name, updated_at)
    values (p_sys, v_cust, '', p_min, coalesce(p_zero, true), auth.uid(), v_name, now())
    on conflict (sys, cust) where sku = '' do update set min_qty = excluded.min_qty, zero = excluded.zero,
      updated_by = excluded.updated_by, updated_by_name = excluded.updated_by_name, updated_at = now()
    returning r.* into v;
  else
    if v_cust = '' then
      v_cust := coalesce((select cust from public.stock_levels where sys = p_sys and sku = v_sku),
                         (select cust from public.stock_alerts where sys = p_sys and sku = v_sku), '');
    end if;
    insert into public.stock_alert_rules as r (sys, cust, sku, min_qty, zero, updated_by, updated_by_name, updated_at)
    values (p_sys, v_cust, v_sku, p_min, coalesce(p_zero, true), auth.uid(), v_name, now())
    on conflict (sys, sku) where sku <> '' do update set cust = excluded.cust, min_qty = excluded.min_qty, zero = excluded.zero,
      updated_by = excluded.updated_by, updated_by_name = excluded.updated_by_name, updated_at = now()
    returning r.* into v;
  end if;
  perform public.stock_alert_eval(p_sys, null, null, null, true, true);
  return v;
end $$;

create or replace function public.stock_alert_rule_delete(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_sys text;
begin
  if not public.is_active() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtext('dzf.stock_alert'));
  delete from public.stock_alert_rules where id = p_id returning sys into v_sys;
  if v_sys is not null then
    perform public.stock_alert_eval(v_sys, null, null, null, true, true);
  end if;
end $$;

-- 选班组（管理员）；p_team 空 = 不建提醒
create or replace function public.stock_alert_set_team(p_team uuid) returns public.stock_alert_config
language plpgsql security definer set search_path = public as $$
declare
  v public.stock_alert_config;
begin
  if not public.is_admin() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_team is not null and not exists (select 1 from public.teams where id = p_team) then
    raise exception 'team % not found', p_team using errcode = 'P0002';
  end if;
  update public.stock_alert_config set team_id = p_team, updated_by = auth.uid(), updated_at = now()
   where id = 1 returning * into v;
  return v;
end $$;

-- 内部函数不给 app 直接调
revoke all on function public.stock_alert_eval(text, jsonb, timestamptz, text, boolean, boolean) from public, anon, authenticated;
revoke all on function public.stock_alert_remind(jsonb) from public, anon, authenticated;
revoke all on function public.stock_alert_apply(text, jsonb, jsonb, text[]) from public, anon;
revoke all on function public.stock_alert_rule_save(text, text, text, int, boolean, text) from public, anon;
revoke all on function public.stock_alert_rule_delete(uuid) from public, anon;
revoke all on function public.stock_alert_set_team(uuid) from public, anon;
grant execute on function public.stock_alert_apply(text, jsonb, jsonb, text[]) to authenticated;
grant execute on function public.stock_alert_rule_save(text, text, text, int, boolean, text) to authenticated;
grant execute on function public.stock_alert_rule_delete(uuid) to authenticated;
grant execute on function public.stock_alert_set_team(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 实时订阅（预警页、规则、各系统状态、设置）；stock_levels 不推（app 要的时候自己查）
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['stock_alerts', 'stock_alert_rules', 'stock_alert_sys', 'stock_alert_config'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
