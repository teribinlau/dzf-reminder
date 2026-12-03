import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { askConfirm, useStore } from '../../lib/store';
import { hhmm } from '../../lib/stocktake';
import { useStockAlerts, type CheckError } from '../../lib/useStockAlerts';
import { alertReasons, coverDefaultOf, customersOf, effectiveRule, previewRule, sortAlerts, stockSysName } from '../../lib/stockAlerts';
import { STOCK_SYS, type StockAlert, type StockAlertRule, type StockAlertRuleInput, type StockSys } from '../../lib/types';
import { IconEdit, IconRefresh, IconSearch, IconTrash } from '../Icons';

type Tab = 'list' | 'rules';
type SysFilter = 'all' | StockSys;

/** 规则表单里正在改的那条（min、cover 是输入框里的字；cover 空 = 跟默认） */
interface Draft {
  sys: StockSys;
  cust: string;
  sku: string;
  min: string;
  zero: boolean;
  cover: string;
}

/** 管理员选默认够卖天数的选项（现在的值不在里面就加上） */
const COVER_CHOICES = [0, 3, 5, 7, 10, 14, 21, 30, 45, 60, 90];
/** 够卖天数：数据库 numeric 可能是字符串 → 一位小数的字 */
const days1 = (v: number | string | null | undefined) => (v == null ? '' : Number(v).toFixed(1));

const teamName = (t: { name_zh: string; name_de: string }, lang: string) => (lang.startsWith('de') ? t.name_de : t.name_zh);

function checkErrText(e: CheckError, t: (k: string, o?: Record<string, unknown>) => string): string {
  if (e.code === 'auth') return t('stockAlert.err.auth');
  if (e.code === 'net') return t('stockAlert.err.net');
  if (e.code === 'server') return /BUSY|SYNC/.test(e.detail) ? t('stockAlert.err.busy') : t('stockAlert.err.server', { msg: e.detail });
  return t('stockAlert.err.db', { msg: e.detail });
}

function AlertRow({ a, lang, onLookup, onRule, onMute }: { a: StockAlert; lang: string; onLookup: () => void; onRule: () => void; onMute: () => void }) {
  const { t } = useTranslation();
  const why = alertReasons(a);
  const facts = [
    t('stockAlert.onhand', { n: a.onhand }),
    a.out_qty ? t('stockAlert.out', { n: a.out_qty }) : '',
    a.other ? t('stockAlert.other', { n: a.other }) : '',
    a.q7 != null ? t('stockAlert.q7', { n: a.q7 }) : '',
    a.kind === 'low' && a.cover_left != null
      ? why.cover
        ? t('stockAlert.coverLeftBelow', { d: days1(a.cover_left), n: a.cover_days })
        : t('stockAlert.coverLeft', { d: days1(a.cover_left) })
      : '',
    a.prev_avail != null ? t('stockAlert.prev', { n: a.prev_avail }) : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className={`sa-row ${a.kind}`} data-sku={a.sku} data-sys={a.sys} data-kind={a.kind}>
      <div className="td-row-main">
        <span className="sa-head">
          <span className="td-tag">{stockSysName(a.sys, lang)}</span>
          <b className="sa-sku">{a.sku}</b>
          {a.cust && <span className="sa-cust">{a.cust}</span>}
        </span>
        <span className="td-meta">{facts}</span>
        <span className="td-meta">
          {a.gone && <span className="red">{t('stockAlert.gone')} · </span>}
          {t(a.notified_at ? 'stockAlert.since' : 'stockAlert.sinceQuiet', { time: hhmm(a.notified_at ?? a.since) })}
        </span>
      </div>
      <div className="sa-side">
        <span className={`sa-qty ${a.kind}`}>
          <b>{a.avail}</b>
          <small>{why.min ? t('stockAlert.belowN', { n: a.min_qty }) : why.cover ? t('stockAlert.coverShort', { d: days1(a.cover_left) }) : t('stockAlert.avail')}</small>
        </span>
        <span className="sa-actions">
          <button className="mini-btn" onClick={onLookup}>
            {t('stockAlert.lookup')}
          </button>
          <button className="mini-btn" onClick={onRule}>
            {t('stockAlert.rule')}
          </button>
          <button className="mini-btn" onClick={onMute} data-act="mute">
            {t('stockAlert.mute')}
          </button>
        </span>
      </div>
    </div>
  );
}

/** 规则一句话；coverDefault = null：数据库没跑 0016，不提天数 */
function ruleText(r: Pick<StockAlertRule, 'min_qty' | 'zero' | 'cover_days'>, coverDefault: number | null, t: (k: string, o?: Record<string, unknown>) => string): string {
  const cover = coverDefault == null ? 0 : (r.cover_days ?? coverDefault);
  if (r.min_qty == null && !r.zero && cover === 0) return t('stockAlert.ruleOff');
  return [
    r.min_qty != null ? t('stockAlert.ruleMin', { n: r.min_qty }) : '',
    coverDefault == null ? '' : cover === 0 ? t('stockAlert.ruleNoCover') : t(r.cover_days == null ? 'stockAlert.ruleCoverDefault' : 'stockAlert.ruleCover', { n: cover }),
    r.zero ? t('stockAlert.ruleZero') : t('stockAlert.ruleNoZero'),
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * 「仓库」→「预警」：四个系统的库存每次同步后按规则对一遍 —— 从有货变成 0、低于设定的件数、按最近出库够卖不到几天（0016）。
 *   - 预警：缺货在前、库存紧张在后；每条可以去查库位、改这个 SKU 的规则、以后不提醒。
 *   - 规则：按客户设 N 和天数，个别 SKU 单独设；没设规则的客户看「变成 0」和默认天数（管理员设，默认 7 天）。
 *   - 新出现的预警由数据库建一条提醒派给设置里的班组（管理员选）。
 */
export function StockAlertView({ active, onLookup }: { active: boolean; onLookup: (sku: string) => void }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const data = useStockAlerts();
  const me = useStore((s) => s.me);
  const teams = useStore((s) => s.teams);
  const pushToast = useStore((s) => s.pushToast);
  const isAdmin = me?.role === 'admin';
  const [tab, setTab] = useState<Tab>('list');
  const [sys, setSys] = useState<SysFilter>('all');
  const [q, setQ] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);

  const st = data.state;
  const ready = !!st?.ready;

  useEffect(() => {
    if (active && !st && !data.loading) void data.reload();
  }, [active, st, data]);
  // 规则页要用库存合计（选客户 / SKU、预览会列出几个）
  useEffect(() => {
    if (active && ready && (tab === 'rules' || draft)) void data.loadLevels().catch(() => undefined);
  }, [active, ready, tab, draft, data, st?.config?.md5]);

  const needle = q.trim().toUpperCase();
  const alerts = useMemo(() => {
    const list = (st?.alerts ?? []).filter((a) => (sys === 'all' || a.sys === sys) && (!needle || a.sku.toUpperCase().includes(needle) || a.cust.toUpperCase().includes(needle)));
    return sortAlerts(list);
  }, [st?.alerts, sys, needle]);
  const zero = alerts.filter((a) => a.kind === 'zero');
  const low = alerts.filter((a) => a.kind === 'low');
  const rules = useMemo(
    () =>
      (st?.rules ?? [])
        .filter((r) => (sys === 'all' || r.sys === sys) && (!needle || r.sku.toUpperCase().includes(needle) || r.cust.toUpperCase().includes(needle)))
        .sort((a, b) => STOCK_SYS.indexOf(a.sys) - STOCK_SYS.indexOf(b.sys) || a.cust.localeCompare(b.cust) || (a.sku ? 1 : 0) - (b.sku ? 1 : 0) || a.sku.localeCompare(b.sku)),
    [st?.rules, sys, needle],
  );
  const held = (st?.sys ?? []).filter((s) => s.held_at);
  const team = teams.find((x) => x.id === st?.config?.team_id) ?? null;
  /** 数据库跑了 0016（能按够卖天数算） */
  const coverReady = typeof st?.config?.cover_default === 'number';
  /** 算的时候用的默认天数（没跑 0016 = 0，不按天数） */
  const coverDef = coverReady ? coverDefaultOf(st?.config) : 0;
  /** 同步过、但这次没带动销数据的系统（这些不按天数算） */
  const noRate = coverReady && coverDef > 0 ? (st?.sys ?? []).filter((x) => x.sync_at && x.rated === false).map((x) => stockSysName(x.sys, lang)) : [];

  const checkNow = async (force: StockSys[] = []) => {
    try {
      const res = await data.checkNow(force);
      if (res === 'skip') return;
      const names = (l: StockSys[]) => l.map((s) => stockSysName(s, lang)).join('、');
      if (!res) pushToast({ title: t('stockAlert.checkedNone'), body: '', kind: 'info' });
      else if (!res.done.length && res.held.length) {
        // 只有「看着不对」：页面上有提示条；管理员那边后台已经弹过一条（useStockAlertWatcher），这里只给成员弹
        if (!isAdmin) pushToast({ title: t('stockAlert.heldToast', { sys: names(res.held) }), body: t('stockAlert.heldMember'), kind: 'info' });
      } else {
        pushToast({
          title: res.done.length ? t('stockAlert.checkedDone', { sys: names(res.done), count: res.notified }) : t('stockAlert.checkedNothing'),
          body: [res.held.length ? t('stockAlert.checkedHeld', { sys: names(res.held) }) : '', res.notified && !team ? t('stockAlert.noTeamHint') : ''].filter(Boolean).join(' '),
          kind: 'info',
        });
      }
    } catch {
      /* 出错显示在页面上（checkError） */
    }
  };

  const openDraft = (d: Partial<Draft> & { sys: StockSys }) => {
    setDraft({ cust: '', sku: '', min: '', zero: true, cover: '', ...d });
    setTab('rules');
  };
  const coverText = (r: StockAlertRule | null) => (r?.cover_days != null ? String(r.cover_days) : '');
  const ruleFor = (a: StockAlert) => {
    const r = effectiveRule(st?.rules ?? [], a.sys, a.sku, a.cust, coverDef);
    openDraft({ sys: a.sys, cust: a.cust, sku: a.sku, min: r.min != null ? String(r.min) : '', zero: r.zero, cover: coverText(r.rule) });
  };
  const mute = async (a: StockAlert) => {
    if (!(await askConfirm({ body: t('stockAlert.muteAsk', { sku: a.sku }), ok: t('stockAlert.mute') }))) return;
    try {
      await data.saveRule({ sys: a.sys, cust: a.cust, sku: a.sku, min_qty: null, zero: false, cover_days: coverReady ? 0 : null });
    } catch (e) {
      pushToast({ title: t('stockAlert.err.save'), body: String((e as Error)?.message ?? e), kind: 'error' });
    }
  };

  const minVal = draft ? draft.min.trim() : '';
  const minNum = minVal === '' ? null : /^\d+$/.test(minVal) ? Number(minVal) : NaN;
  const minBad = minNum != null && (!Number.isInteger(minNum) || minNum < 1 || minNum > 1000000);
  const coverVal = draft && coverReady ? draft.cover.trim() : '';
  const coverNum = coverVal === '' ? null : /^\d+$/.test(coverVal) ? Number(coverVal) : NaN;
  const coverBad = coverNum != null && (!Number.isInteger(coverNum) || coverNum < 0 || coverNum > 365);
  const draftBad = !draft || (!draft.cust.trim() && !draft.sku.trim()) || minBad || coverBad;
  const input: StockAlertRuleInput | null =
    draft && !draftBad ? { sys: draft.sys, cust: draft.cust.trim(), sku: draft.sku.trim(), min_qty: minNum, zero: draft.zero, cover_days: coverNum } : null;
  /** 这条规则实际用的天数（空 = 跟默认） */
  const inputCover = input ? (input.cover_days ?? coverDef) : 0;
  const preview = input && data.levels && (input.min_qty != null || inputCover > 0) ? previewRule(data.levels, st?.rules ?? [], input, coverDef) : null;
  const previewWhy = input
    ? [input.min_qty != null ? t('stockAlert.fWhyMin', { n: input.min_qty }) : '', inputCover > 0 ? t('stockAlert.fWhyCover', { n: inputCover }) : '']
        .filter(Boolean)
        .join(` ${t('stockAlert.fWhyOr')} `)
    : '';
  const custOptions = useMemo(() => (draft && data.levels ? customersOf(data.levels, draft.sys) : []), [draft?.sys, data.levels]); // eslint-disable-line react-hooks/exhaustive-deps
  const skuOptions = useMemo(() => {
    if (!draft || !data.levels) return [];
    const c = draft.cust.trim();
    return data.levels.filter((l) => l.sys === draft.sys && (!c || l.cust === c)).slice(0, 400);
  }, [draft?.sys, draft?.cust, data.levels]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveDraft = async () => {
    if (!input) return;
    setSaving(true);
    try {
      await data.saveRule(input);
      setDraft(null);
    } catch (e) {
      pushToast({ title: t('stockAlert.err.save'), body: String((e as Error)?.message ?? e), kind: 'error' });
    } finally {
      setSaving(false);
    }
  };
  const delRule = async (r: StockAlertRule) => {
    if (!(await askConfirm({ body: t('stockAlert.delAsk', { what: r.sku || r.cust }), ok: t('stockAlert.del'), danger: true }))) return;
    try {
      await data.deleteRule(r.id);
    } catch (e) {
      pushToast({ title: t('stockAlert.err.save'), body: String((e as Error)?.message ?? e), kind: 'error' });
    }
  };
  const pickTeam = async (id: string) => {
    try {
      await data.setTeam(id || null);
    } catch (e) {
      pushToast({ title: t('stockAlert.err.save'), body: String((e as Error)?.message ?? e), kind: 'error' });
    }
  };
  const pickCover = async (days: number) => {
    try {
      await data.setCover(days);
    } catch (e) {
      pushToast({ title: t('stockAlert.err.save'), body: String((e as Error)?.message ?? e), kind: 'error' });
    }
  };
  const coverChoices = [...new Set([...COVER_CHOICES, coverDef])].sort((a, b) => a - b);

  if (st && !st.ready) {
    return (
      <div className="st-view sa-view">
        <div className="st-empty">{t('stockAlert.needMigration')}</div>
      </div>
    );
  }

  const syncLine = STOCK_SYS.map((s) => st?.sys.find((x) => x.sys === s))
    .filter((x): x is NonNullable<typeof x> => !!x && !!x.sync_at)
    .map((x) => `${stockSysName(x.sys, lang)} ${x.sync_dt || hhmm(x.sync_at)}`)
    .join(' · ');

  return (
    <div className="st-view td-view sa-view">
      <div className="st-top">
        <div className="st-title-row">
          <div className="st-title">
            <h2>{t('stockAlert.title')}</h2>
            <div className="st-sub">{t('stockAlert.sub')}</div>
          </div>
          <div className="grow" />
          <button className="mini-btn" id="sa-check" disabled={data.checking || !ready} onClick={() => void checkNow()}>
            <IconRefresh size={13} /> {data.checking ? t('stockAlert.checking') : t('stockAlert.checkNow')}
          </button>
        </div>
        <div className="st-admin sa-status">
          <span>{syncLine ? t('stockAlert.synced', { list: syncLine }) : t('stockAlert.neverSynced')}</span>
          {data.checkedAt > 0 && <span>· {t('stockAlert.checkedAt', { time: hhmm(new Date(data.checkedAt).toISOString()) })}</span>}
          {noRate.length > 0 && <span id="sa-norate">· {t('stockAlert.noRate', { list: noRate.join(lang.startsWith('de') ? ', ' : '、') })}</span>}
        </div>
        <div className="st-admin sa-team">
          <span>{t('stockAlert.teamLabel')}</span>
          {isAdmin ? (
            <select id="sa-team" value={st?.config?.team_id ?? ''} onChange={(e) => void pickTeam(e.target.value)} disabled={!ready}>
              <option value="">{t('stockAlert.teamNone')}</option>
              {teams.map((x) => (
                <option key={x.id} value={x.id}>
                  {teamName(x, lang)}
                </option>
              ))}
            </select>
          ) : (
            <b>{team ? teamName(team, lang) : t('stockAlert.teamNone')}</b>
          )}
          {!team && ready && <span className="muted">{t('stockAlert.teamNoneHint')}</span>}
        </div>
        {ready && (coverReady || isAdmin) && (
          <div className="st-admin sa-team sa-cover">
            <span>{t('stockAlert.coverLabel')}</span>
            {!coverReady ? (
              <span className="muted" id="sa-need-cover">
                {t('stockAlert.needCover')}
              </span>
            ) : isAdmin ? (
              <select id="sa-cover" value={coverDef} onChange={(e) => void pickCover(Number(e.target.value))}>
                {coverChoices.map((n) => (
                  <option key={n} value={n}>
                    {n === 0 ? t('stockAlert.coverOff') : t('stockAlert.coverDays', { n })}
                  </option>
                ))}
              </select>
            ) : (
              <b id="sa-cover-text">{coverDef === 0 ? t('stockAlert.coverOff') : t('stockAlert.coverDays', { n: coverDef })}</b>
            )}
            {coverReady && coverDef > 0 && <span className="muted">{t('stockAlert.coverHint')}</span>}
          </div>
        )}
        <div className="st-admin td-bar">
          <div className="seg sm" role="tablist">
            <button role="tab" aria-selected={tab === 'list'} className={tab === 'list' ? 'active' : ''} onClick={() => setTab('list')} id="sa-tab-list">
              {t('stockAlert.tabList')}
              <span className="td-n">{(st?.alerts ?? []).length}</span>
            </button>
            <button role="tab" aria-selected={tab === 'rules'} className={tab === 'rules' ? 'active' : ''} onClick={() => setTab('rules')} id="sa-tab-rules">
              {t('stockAlert.tabRules')}
              <span className="td-n">{(st?.rules ?? []).length}</span>
            </button>
          </div>
          <div className="grow" />
          <select className="sa-sys" value={sys} onChange={(e) => setSys(e.target.value as SysFilter)} aria-label={t('stockAlert.sysAll')}>
            <option value="all">{t('stockAlert.sysAll')}</option>
            {STOCK_SYS.map((s) => (
              <option key={s} value={s}>
                {stockSysName(s, lang)}
              </option>
            ))}
          </select>
          <label className="sa-search">
            <IconSearch size={13} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('stockAlert.search')} />
          </label>
        </div>
      </div>
      {data.loadError && (
        <div className="st-error">
          {data.loadError}
          <button className="btn soft sm" onClick={() => void data.reload()}>
            {t('stock.retry')}
          </button>
        </div>
      )}
      {data.checkError && <div className="st-error" id="sa-check-error">{checkErrText(data.checkError, t)}</div>}
      <div className="td-list">
        {held.map((h) => (
          <div className="td-note sa-held" key={h.sys} data-sys={h.sys}>
            <span>
              {t('stockAlert.held', { sys: stockSysName(h.sys, lang), time: h.held_dt || hhmm(h.held_at), drop: h.held_drop ?? 0, total: h.held_total ?? 0 })}
              {!isAdmin && ` ${t('stockAlert.heldMember')}`}
            </span>
            {isAdmin && (
              <button className="mini-btn danger" disabled={data.checking} onClick={() => void checkNow([h.sys])} data-act="force">
                {t('stockAlert.force')}
              </button>
            )}
          </div>
        ))}
        {!st && <div className="st-empty">{t('stock.loading')}</div>}
        {st && tab === 'list' && (
          <>
            {!alerts.length && (
              <div className="st-empty td-empty">
                <b>{(st.alerts ?? []).length ? t('stockAlert.noneMatch') : t('stockAlert.none')}</b>
                {!(st.alerts ?? []).length && <span>{st.sys.length ? t('stockAlert.noneHint') : t('stockAlert.firstHint')}</span>}
              </div>
            )}
            {[
              { key: 'zero', title: t('stockAlert.groupZero'), list: zero },
              { key: 'low', title: t('stockAlert.groupLow'), list: low },
            ]
              .filter((g) => g.list.length)
              .map((g) => (
                <section className="td-group" key={g.key} data-group={g.key}>
                  <h3>
                    {g.title}
                    <span className="td-n">{g.list.length}</span>
                  </h3>
                  {g.list.map((a) => (
                    <AlertRow key={`${a.sys}|${a.sku}`} a={a} lang={lang} onLookup={() => onLookup(a.sku)} onRule={() => ruleFor(a)} onMute={() => void mute(a)} />
                  ))}
                </section>
              ))}
          </>
        )}
        {st && tab === 'rules' && (
          <>
            <div className="td-note">
              <span>
                {t('stockAlert.defaultRule')}
                {coverDef > 0 && t('stockAlert.defaultCover', { n: coverDef })}
                {t(coverReady ? 'stockAlert.defaultTail' : 'stockAlert.defaultTailMin')}
              </span>
              {!draft && (
                <button className="mini-btn on" id="sa-add-rule" onClick={() => openDraft({ sys: sys === 'all' ? 'B3' : sys })}>
                  {t('stockAlert.addRule')}
                </button>
              )}
            </div>
            {draft && (
              <form
                className="sa-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void saveDraft();
                }}
              >
                <label>
                  <span>{t('stockAlert.fSys')}</span>
                  <select value={draft.sys} onChange={(e) => setDraft({ ...draft, sys: e.target.value as StockSys, cust: '', sku: '' })} id="sa-f-sys">
                    {STOCK_SYS.map((s) => (
                      <option key={s} value={s}>
                        {stockSysName(s, lang)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>{t('stockAlert.fCust')}</span>
                  <input id="sa-f-cust" list="sa-cust-list" value={draft.cust} onChange={(e) => setDraft({ ...draft, cust: e.target.value.toUpperCase() })} placeholder={t('stockAlert.fCustPh')} />
                  <datalist id="sa-cust-list">
                    {custOptions.map(([c, n]) => (
                      <option key={c} value={c}>
                        {t('stockAlert.skuCount', { n })}
                      </option>
                    ))}
                  </datalist>
                </label>
                <label>
                  <span>{t('stockAlert.fSku')}</span>
                  <input
                    id="sa-f-sku"
                    list="sa-sku-list"
                    value={draft.sku}
                    onChange={(e) => {
                      const sku = e.target.value.trim();
                      const hit = data.levels?.find((l) => l.sys === draft.sys && l.sku === sku);
                      setDraft({ ...draft, sku: e.target.value, cust: hit && !draft.cust ? hit.cust : draft.cust });
                    }}
                    placeholder={t('stockAlert.fSkuPh')}
                  />
                  <datalist id="sa-sku-list">
                    {skuOptions.map((l) => (
                      <option key={l.sku} value={l.sku}>
                        {t('stockAlert.availN', { n: l.avail })}
                      </option>
                    ))}
                  </datalist>
                </label>
                <label>
                  <span>{t('stockAlert.fMin')}</span>
                  <input id="sa-f-min" inputMode="numeric" value={draft.min} onChange={(e) => setDraft({ ...draft, min: e.target.value })} placeholder={t('stockAlert.fMinPh')} />
                </label>
                {coverReady && (
                  <label>
                    <span>{t('stockAlert.fCover')}</span>
                    <input
                      id="sa-f-cover"
                      inputMode="numeric"
                      value={draft.cover}
                      onChange={(e) => setDraft({ ...draft, cover: e.target.value })}
                      placeholder={coverDef > 0 ? t('stockAlert.fCoverPh', { n: coverDef }) : t('stockAlert.fCoverPhOff')}
                    />
                  </label>
                )}
                <label className="sa-check">
                  <input type="checkbox" id="sa-f-zero" checked={draft.zero} onChange={(e) => setDraft({ ...draft, zero: e.target.checked })} />
                  <span>{t('stockAlert.fZero')}</span>
                </label>
                <div className="sa-form-foot">
                  <span className="muted" id="sa-preview">
                    {draftBad
                      ? minBad
                        ? t('stockAlert.fMinBad')
                        : coverBad
                          ? t('stockAlert.fCoverBad')
                          : t('stockAlert.fNeed')
                      : input && input.min_qty == null && !input.zero && inputCover === 0
                        ? t('stockAlert.fOff')
                        : preview != null
                          ? t('stockAlert.fPreview', { count: preview, why: previewWhy })
                          : input?.sku
                            ? t('stockAlert.fSkuWins')
                            : ''}
                  </span>
                  <div className="grow" />
                  <button type="button" className="mini-btn" onClick={() => setDraft(null)}>
                    {t('actions.cancel')}
                  </button>
                  <button type="submit" className="mini-btn on" disabled={draftBad || saving} id="sa-f-save">
                    {t('actions.save')}
                  </button>
                </div>
              </form>
            )}
            {!rules.length && !draft && <div className="st-empty">{(st.rules ?? []).length ? t('stockAlert.noneMatch') : t('stockAlert.noRules')}</div>}
            {STOCK_SYS.filter((s) => rules.some((r) => r.sys === s)).map((s) => (
              <section className="td-group" key={s}>
                <h3>{stockSysName(s, lang)}</h3>
                {rules
                  .filter((r) => r.sys === s)
                  .map((r) => (
                    <div className={`sa-rule ${r.min_qty == null && !r.zero && (coverReady ? (r.cover_days ?? coverDef) : 0) === 0 ? 'off' : ''}`} key={r.id} data-rule={r.sku || r.cust}>
                      <div className="td-row-main">
                        <span className="sa-head">
                          <span className="td-tag">{r.sku ? t('stockAlert.kindSku') : t('stockAlert.kindCust')}</span>
                          <b className="sa-sku">{r.sku || r.cust}</b>
                          {r.sku && r.cust && <span className="sa-cust">{r.cust}</span>}
                        </span>
                        <span className="td-meta">{ruleText(r, coverReady ? coverDef : null, t)}</span>
                        <span className="td-meta">{t('stockAlert.ruleBy', { name: r.updated_by_name || '—', time: hhmm(r.updated_at) })}</span>
                      </div>
                      <span className="sa-actions">
                        <button
                          className="icon-btn"
                          aria-label={t('stockAlert.edit')}
                          title={t('stockAlert.edit')}
                          onClick={() => openDraft({ sys: r.sys, cust: r.cust, sku: r.sku, min: r.min_qty != null ? String(r.min_qty) : '', zero: r.zero, cover: coverText(r) })}
                        >
                          <IconEdit size={15} />
                        </button>
                        <button className="icon-btn" aria-label={t('stockAlert.del')} title={t('stockAlert.del')} onClick={() => void delRule(r)}>
                          <IconTrash size={15} />
                        </button>
                      </span>
                    </div>
                  ))}
              </section>
            ))}
          </>
        )}
      </div>
    </div>
  );
}
