// 库存预警：规则怎么算、提醒写什么 —— 和数据库里 0015 的 stock_alert_eval / stock_alert_remind 一样。
// 正式环境由数据库算（谁的 app 开着都可以交数据，同一次同步只算一次）；这一份给演示模式用，
// 页面上「设了这条规则会列出几个」的预览也用它。
//
// 可用 = 在库 − 待出（只算良品，一个系统里同一个 SKU 所有库位加起来）。WMS 里批次清零的 SKU 不会出现在数据里，按 0 算。
//   - 从有货变成 0：可用从 > 0 变成 ≤ 0（包括 SKU 没了）。没设规则的客户默认开着。
//   - 低于 N：可用 < N。按客户设，个别 SKU 单独设（单独设的整条优先于客户的）。
//   - 新出现的（或者从低于 N 变成 0 的）一次同步合起来建一条提醒；没补货之前不再提醒；补回 ≥ N（没设 N 的：> 0）自动去掉。
//   - 改规则只重新算，不建提醒；某个系统第一次处理只当底数；一下子很多 SKU 变成 0（≥ 20 个且 ≥ 原来有货的 30%）先不算。
import { STOCK_SYS, type StockAlert, type StockAlertConfig, type StockAlertKind, type StockAlertResult, type StockAlertRule, type StockAlertRuleInput, type StockAlertSys, type StockLevel, type StockSys } from './types';
import { sysName } from './tidy';

/** /api/stock?levels=1 里的一行：[SKU, 客户, 在库, 待出, 暂存 + 不良品] */
export type LevelRow = [string, string, number, number, number];

export interface SyncInfo {
  at?: string | null;
  dt?: string;
  n?: number;
}

/** SKU 工具的一份数据：md5、各系统同步时间、每个系统每个 SKU 的合计 */
export interface LevelsFeed {
  md5: string;
  sync: Partial<Record<StockSys, SyncInfo>>;
  levels: Partial<Record<StockSys, LevelRow[]>>;
}

/** 一下子变成 0 的 SKU 数到这么多、且占原来有货的这么大比例：先不算 */
export const HOLD_MIN = 20;
/** 比例按十分之几算（3 = 30%），和数据库里一样用整数比，不会有小数误差 */
export const HOLD_TENTHS = 3;
/** 提醒备注里最多列这么多个 SKU */
export const NOTE_MAX = 60;

const isSys = (s: unknown): s is StockSys => typeof s === 'string' && (STOCK_SYS as string[]).includes(s);
const num = (v: unknown) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*-?\d{1,12}(\.\d+)?\s*$/.test(v) ? Number(v) : 0;
  return Number.isFinite(n) ? Math.max(-1e9, Math.min(1e9, Math.round(n))) : 0;
};

/** /api/stock?levels=1 回来的 JSON：same = 和 v 一样（没新数据）；形状不对抛错 */
export function parseLevels(j: unknown): { same: true; md5: string; sync: LevelsFeed['sync'] } | ({ same: false } & LevelsFeed) {
  const o = j as { v?: unknown; same?: unknown; md5?: unknown; sync?: unknown; levels?: unknown } | null;
  if (!o || o.v !== 1 || typeof o.md5 !== 'string' || !/^[0-9a-f]{32}$/.test(o.md5)) throw new Error('bad levels reply');
  const sync: LevelsFeed['sync'] = {};
  if (o.sync && typeof o.sync === 'object') {
    for (const [k, v] of Object.entries(o.sync as Record<string, unknown>)) {
      if (!isSys(k) || !v || typeof v !== 'object') continue;
      const x = v as { at?: unknown; dt?: unknown; n?: unknown };
      sync[k] = { at: typeof x.at === 'string' ? x.at : null, dt: typeof x.dt === 'string' ? x.dt : '', n: typeof x.n === 'number' ? x.n : undefined };
    }
  }
  if (o.same === true) return { same: true, md5: o.md5, sync };
  if (!o.levels || typeof o.levels !== 'object') throw new Error('bad levels reply');
  const levels: LevelsFeed['levels'] = {};
  for (const [k, v] of Object.entries(o.levels as Record<string, unknown>)) {
    if (!isSys(k) || !Array.isArray(v)) continue;
    levels[k] = v.filter((r): r is unknown[] => Array.isArray(r) && typeof r[0] === 'string' && !!r[0].trim()).map((r) => [String(r[0]).trim(), typeof r[1] === 'string' ? r[1] : '', num(r[2]), num(r[3]), num(r[4])]);
  }
  return { same: false, md5: o.md5, sync, levels };
}

/** 系统的叫法：中文界面 B3 → 盘古、HP → 海派；德语界面 B3 → teknihall、HP → Happie */
export function stockSysName(s: string, lang: string): string {
  if (lang.startsWith('de')) return s === 'B3' ? 'teknihall' : s === 'HP' ? 'Happie' : s;
  return sysName(s);
}

/** 这个 SKU 现在按哪条规则算 */
export function effectiveRule(rules: StockAlertRule[], sys: StockSys, sku: string, cust: string): { min: number | null; zero: boolean; rule: StockAlertRule | null; from: 'sku' | 'cust' | 'default' } {
  const rs = rules.find((r) => r.sys === sys && r.sku !== '' && r.sku === sku);
  if (rs) return { min: rs.min_qty, zero: rs.zero, rule: rs, from: 'sku' };
  const rc = cust ? rules.find((r) => r.sys === sys && r.sku === '' && r.cust === cust) : undefined;
  if (rc) return { min: rc.min_qty, zero: rc.zero, rule: rc, from: 'cust' };
  return { min: null, zero: true, rule: null, from: 'default' };
}

/** 一个 SKU 该不该预警：kind = null 不预警 */
export function judge(avail: number, prevAvail: number | null, hadAlert: boolean, min: number | null, zero: boolean): StockAlertKind | null {
  const hit = (zero && avail <= 0 && ((prevAvail ?? 0) > 0 || hadAlert)) || (min != null && avail < min);
  return hit ? (avail <= 0 ? 'zero' : 'low') : null;
}

/** 设了这条规则以后，这些 SKU 里有几个会列出来（不算「变成 0」—— 那个要等下次同步才知道） */
export function previewRule(levels: StockLevel[], rules: StockAlertRule[], input: StockAlertRuleInput): number {
  if (input.min_qty == null) return 0;
  const others = rules.filter((r) => !(r.sys === input.sys && r.sku === input.sku && (input.sku !== '' || r.cust === input.cust)));
  const draft: StockAlertRule = { ...input, id: '', updated_by: null, updated_by_name: '', updated_at: '' };
  const all = [...others, draft];
  let n = 0;
  for (const l of levels) {
    if (l.sys !== input.sys) continue;
    if (input.sku ? l.sku !== input.sku : l.cust !== input.cust) continue;
    const r = effectiveRule(all, l.sys, l.sku, l.cust);
    if (r.min != null && l.avail < r.min) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// 内存里的一份「数据库」（演示模式）
// ---------------------------------------------------------------------------
export interface AlertDb {
  config: StockAlertConfig;
  rules: StockAlertRule[];
  levels: StockLevel[];
  sys: StockAlertSys[];
  alerts: StockAlert[];
}

/** 算一个系统；rows = null：不换数据，按存着的重新算（改规则之后）。返回新出现 / 升级成 0 的 SKU */
export function evalSystem(
  db: AlertDb,
  sys: StockSys,
  rows: LevelRow[] | null,
  opt: { at: string | null; dt: string; silent: boolean; force: boolean; now: string },
): { held: boolean; notified: string[]; drop: number; total: number } {
  const prev = new Map(db.levels.filter((l) => l.sys === sys).map((l) => [l.sku, l]));
  const fresh = new Map<string, StockLevel>();
  if (rows == null) prev.forEach((l, k) => fresh.set(k, l));
  else
    for (const r of rows) {
      const sku = r[0].trim().slice(0, 200);
      if (!sku || fresh.has(sku)) continue;
      fresh.set(sku, { sys, sku, cust: (r[1] || '').trim().slice(0, 60), onhand: r[2], out_qty: r[3], other: r[4], avail: r[2] - r[3] });
    }
  const old = new Map(db.alerts.filter((a) => a.sys === sys).map((a) => [a.sku, a]));
  const skus = new Set([...fresh.keys(), ...prev.keys(), ...old.keys()]);

  let total = 0;
  let drop = 0;
  for (const s of skus) {
    const p = prev.get(s);
    if (p && p.avail > 0) {
      total++;
      if ((fresh.get(s)?.avail ?? 0) <= 0) drop++;
    }
  }
  if (rows != null && !opt.force && drop >= HOLD_MIN && drop * 10 >= total * HOLD_TENTHS) {
    const st = db.sys.find((x) => x.sys === sys);
    const held = { held_at: opt.at, held_dt: opt.dt, held_drop: drop, held_total: total };
    if (st) Object.assign(st, held);
    else db.sys.push({ sys, sync_at: null, sync_dt: '', skus: 0, checked_at: null, ...held });
    return { held: true, notified: [], drop, total };
  }

  const notified: string[] = [];
  const keep: StockAlert[] = db.alerts.filter((a) => a.sys !== sys);
  for (const s of [...skus].sort()) {
    const n = fresh.get(s);
    const p = prev.get(s);
    const a = old.get(s);
    const cust = n?.cust || p?.cust || a?.cust || '';
    const avail = n ? n.avail : 0;
    const r = effectiveRule(db.rules, sys, s, cust);
    const kind = judge(avail, p ? p.avail : null, !!a, r.min, r.zero);
    if (!kind) continue;
    const notify = !opt.silent && (!a || (a.kind === 'low' && kind === 'zero'));
    if (notify) notified.push(s);
    keep.push({
      sys,
      sku: s,
      cust,
      kind,
      avail,
      onhand: n?.onhand ?? 0,
      out_qty: n?.out_qty ?? 0,
      other: n?.other ?? 0,
      min_qty: r.min,
      prev_avail: a && !notify ? a.prev_avail : opt.silent ? null : (p?.avail ?? null),
      gone: !n,
      since: a ? a.since : opt.now,
      sync_at: a && !notify ? a.sync_at : rows == null ? null : opt.at,
      notified_at: notify ? opt.now : (a?.notified_at ?? null),
      reminder_id: a ? a.reminder_id : null,
      updated_at: opt.now,
    });
  }
  db.alerts = keep;

  if (rows != null) {
    db.levels = [...db.levels.filter((l) => l.sys !== sys), ...fresh.values()];
    const st = db.sys.find((x) => x.sys === sys);
    const done = { sync_at: opt.at, sync_dt: opt.dt, skus: fresh.size, checked_at: opt.now, held_at: null, held_dt: '', held_drop: null, held_total: null };
    if (st) Object.assign(st, done);
    else db.sys.push({ sys, ...done });
  }
  return { held: false, notified, drop, total };
}

/** 交一份数据（stock_alert_apply）：返回结果和这次要建提醒的 SKU */
export function applyFeed(
  db: AlertDb,
  feed: LevelsFeed,
  force: StockSys[],
  now: string,
): { result: Omit<StockAlertResult, 'reminder'>; keys: Array<{ sys: StockSys; sku: string }> } {
  const result: Omit<StockAlertResult, 'reminder'> = { done: [], held: [], need: [], notified: 0 };
  const keys: Array<{ sys: StockSys; sku: string }> = [];
  const limit = Date.parse(now) + 10 * 60000;
  for (const s of STOCK_SYS) {
    const atRaw = feed.sync[s]?.at;
    const atMs = atRaw ? Date.parse(atRaw) : NaN;
    if (!Number.isFinite(atMs) || atMs > limit) continue;
    const at = new Date(atMs).toISOString();
    const st = db.sys.find((x) => x.sys === s);
    const seen = !!st?.sync_at;
    if (seen && atMs <= Date.parse(st!.sync_at!)) continue;
    if (st?.held_at && Date.parse(st.held_at) === atMs && !force.includes(s)) {
      result.held.push(s);
      continue;
    }
    const rows = feed.levels[s];
    if (!Array.isArray(rows)) {
      result.need.push(s);
      continue;
    }
    const r = evalSystem(db, s, rows, { at, dt: (feed.sync[s]?.dt ?? '').slice(0, 40), silent: !seen, force: force.includes(s), now });
    if (r.held) result.held.push(s);
    else {
      result.done.push(s);
      r.notified.forEach((sku) => keys.push({ sys: s, sku }));
    }
  }
  if (!result.need.length) db.config.md5 = feed.md5;
  result.notified = keys.length;
  return { result, keys };
}

/** 预警提醒的标题和备注（中、德）；alerts = 这次新出现 / 升级成 0 的 */
export function reminderText(alerts: StockAlert[]): { title: string; notes: string; title_de: string; notes_de: string; priority: 'high' | 'medium' } {
  const list = alerts.slice().sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'zero' ? -1 : 1) || a.sys.localeCompare(b.sys) || a.cust.localeCompare(b.cust) || (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
  const zero = list.filter((a) => a.kind === 'zero').length;
  const low = list.length - zero;
  const title = `库存预警：${[zero ? `${zero} 个 SKU 缺货` : '', low ? `${low}${zero ? ' 个' : ' 个 SKU '}低于下限` : ''].filter(Boolean).join('、')}`;
  const titleDe = `Bestandswarnung: ${[zero ? `${zero} SKU ausverkauft` : '', low ? `${low} SKU unter Mindestbestand` : ''].filter(Boolean).join(', ')}`;
  let zh = '';
  let de = '';
  let last = '';
  list.slice(0, NOTE_MAX).forEach((a) => {
    if (a.kind !== last) {
      zh += (zh ? '\n' : '') + (a.kind === 'zero' ? '缺货（可用 0）：' : '低于下限：');
      de += (de ? '\n' : '') + (a.kind === 'zero' ? 'Ausverkauft (verfügbar 0):' : 'Unter Mindestbestand:');
      last = a.kind;
    }
    zh +=
      `\n· ${stockSysName(a.sys, 'zh')} · ${a.sku}${a.cust ? `（${a.cust}）` : ''}` +
      (a.kind === 'low' ? ` 可用 ${a.avail} < ${a.min_qty}` : a.avail < 0 ? ` 可用 ${a.avail}` : '') +
      (a.prev_avail != null ? `，之前 ${a.prev_avail}` : '') +
      (a.out_qty > 0 ? `，待出 ${a.out_qty}` : '') +
      (a.other > 0 ? `，暂存 / 不良 ${a.other}` : '');
    de +=
      `\n· ${stockSysName(a.sys, 'de')} · ${a.sku}${a.cust ? ` (${a.cust})` : ''}` +
      (a.kind === 'low' ? ` verfügbar ${a.avail} < ${a.min_qty}` : a.avail < 0 ? ` verfügbar ${a.avail}` : '') +
      (a.prev_avail != null ? `, vorher ${a.prev_avail}` : '') +
      (a.out_qty > 0 ? `, reserviert ${a.out_qty}` : '') +
      (a.other > 0 ? `, Zwischenlager / defekt ${a.other}` : '');
  });
  if (list.length > NOTE_MAX) {
    zh += `\n…还有 ${list.length - NOTE_MAX} 个`;
    de += `\n… und ${list.length - NOTE_MAX} weitere`;
  }
  zh += '\n\n全部预警、设规则：仓库 → 预警';
  de += '\n\nAlle Warnungen und Regeln: Lager → Warnungen';
  return { title, notes: zh, title_de: titleDe, notes_de: de, priority: zero ? 'high' : 'medium' };
}

/** 预警页的排序：缺货在前，再按系统、客户、SKU */
export function sortAlerts(list: StockAlert[]): StockAlert[] {
  const order = (s: string) => STOCK_SYS.indexOf(s as StockSys);
  return list
    .slice()
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'zero' ? -1 : 1) || order(a.sys) - order(b.sys) || a.cust.localeCompare(b.cust) || (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
}

/** 一个系统里的客户：[客户, SKU 数]，SKU 多的在前（规则编辑里选客户用） */
export function customersOf(levels: StockLevel[], sys: StockSys): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const l of levels) if (l.sys === sys && l.cust) m.set(l.cust, (m.get(l.cust) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
