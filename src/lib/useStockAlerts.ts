// 库存预警的数据，和「有没有新库存数据」的检查。
//
// 检查在主窗口的后台一直跑（不用打开「仓库」页）：登录后 5–35 秒第一次，之后每 10 分钟一次，窗口回到前台、网络恢复时也查。
// 每次只问 SKU 工具「数据还是不是 <上次处理过的 md5>」（几百字节），变了才拿整份（几十 KB）交给数据库算：
// 哪个系统是新同步、和上次比、建提醒都在数据库里，谁的 app 先交都一样，同一次同步只算一次。
// 预警、规则、各系统状态、设置都很小，放在内存里大家共用；数据库有变化（别人交了数据、改了规则）实时重新取。
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { StockFetchError, type Repo } from './repo';
import { useStore } from './store';
import type { StockAlertResult, StockAlertRuleInput, StockAlertState, StockLevel, StockSys } from './types';
import i18n from '../i18n';
import { stockSysName } from './stockAlerts';

/** 多久问一次 SKU 工具 */
export const CHECK_EVERY_MS = 10 * 60 * 1000;
/** 回到前台时，离上次检查超过这么久才再查 */
const FOCUS_GAP_MS = 2 * 60 * 1000;

export type CheckError = { code: 'auth' | 'net' | 'server' | 'db'; detail: string };

export interface StockAlertsSnapshot {
  state: StockAlertState | null;
  loading: boolean;
  loadError: string | null;
  checking: boolean;
  /** 上次检查的时间（ms）；没查过 = 0 */
  checkedAt: number;
  lastResult: StockAlertResult | null;
  checkError: CheckError | null;
  /** 库存合计（规则编辑用）：按哪份数据（md5）取的 */
  levels: StockLevel[] | null;
  levelsMd5: string;
}

const EMPTY: StockAlertsSnapshot = { state: null, loading: false, loadError: null, checking: false, checkedAt: 0, lastResult: null, checkError: null, levels: null, levelsMd5: '' };
let snap: StockAlertsSnapshot = EMPTY;
/** 这份数据是哪个账号的（换了账号就丢掉） */
let owner = '';
const listeners = new Set<() => void>();

function put(patch: Partial<StockAlertsSnapshot>) {
  snap = { ...snap, ...patch };
  listeners.forEach((l) => l());
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

function own(userId: string) {
  if (owner !== userId) {
    owner = userId;
    snap = EMPTY;
  }
}

function dbErrText(e: unknown): string {
  const err = e as { message?: unknown; code?: unknown } | null;
  const msg = typeof err?.message === 'string' ? err.message : String(e);
  if (err?.code === '42501' || /not allowed/i.test(msg)) return i18n.t('stockAlert.err.denied');
  return msg;
}

export async function reloadStockAlerts(repo: Repo, userId: string): Promise<void> {
  own(userId);
  put({ loading: true });
  try {
    const state = await repo.loadStockAlerts();
    if (owner !== userId) return;
    put({ state, loading: false, loadError: null });
  } catch (e) {
    if (owner !== userId) return;
    put({ loading: false, loadError: dbErrText(e) });
  }
}

/** 问一次有没有新数据；force = 管理员「照样算」的系统 */
export async function checkStockAlerts(repo: Repo, userId: string, force: StockSys[] = []): Promise<StockAlertResult | null | 'skip'> {
  own(userId);
  if (snap.checking) return 'skip';
  if (!snap.state) await reloadStockAlerts(repo, userId);
  if (owner !== userId || !snap.state?.ready) return 'skip';
  put({ checking: true });
  try {
    const res = await repo.checkStockAlerts(snap.state.config?.md5 ?? '', force);
    if (owner !== userId) return 'skip';
    put({ checking: false, checkedAt: Date.now(), lastResult: res ?? snap.lastResult, checkError: null });
    if (res) await reloadStockAlerts(repo, userId); // 实时推送也会来，这里先取一次，自己这边马上看到
    return res;
  } catch (e) {
    if (owner !== userId) return 'skip';
    const err: CheckError = e instanceof StockFetchError ? { code: e.code, detail: e.detail } : { code: 'db', detail: dbErrText(e) };
    put({ checking: false, checkedAt: Date.now(), checkError: err });
    throw e;
  }
}

/**
 * 主窗口里挂一次（App 的 Shell）：登录了就开始后台检查、订阅实时变化。
 * 管理员看到「看着不对、先没算」的同步时弹一条提示（同一次只弹一回）。
 */
export function useStockAlertWatcher(enabled: boolean): void {
  const repo = useStore((s) => s.repo);
  const userId = useStore((s) => s.me?.id ?? '');
  const isAdmin = useStore((s) => s.me?.role === 'admin');

  useEffect(() => {
    if (!enabled || !userId) return;
    let stopped = false;
    let debounce = 0;
    void reloadStockAlerts(repo, userId);
    const off = repo.subscribeStockAlerts(() => {
      window.clearTimeout(debounce);
      debounce = window.setTimeout(() => !stopped && void reloadStockAlerts(repo, userId), 400);
    });
    const run = () => {
      if (stopped || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
      void checkStockAlerts(repo, userId).catch(() => undefined); // 出错记在 checkError 里，预警页上显示；后台不弹
    };
    // 第一次错开一点（大家同时打开应用时不一起去问）
    const first = window.setTimeout(run, 5000 + Math.floor(Math.random() * 30000));
    const timer = window.setInterval(run, CHECK_EVERY_MS);
    const onVis = () => {
      if (document.visibilityState === 'visible' && Date.now() - snap.checkedAt > FOCUS_GAP_MS) run();
    };
    window.addEventListener('online', run);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      stopped = true;
      off();
      window.clearTimeout(first);
      window.clearTimeout(debounce);
      window.clearInterval(timer);
      window.removeEventListener('online', run);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [enabled, repo, userId]);

  // 管理员：有系统的同步看着不对（一下子很多 SKU 变成 0），先没算 —— 提示去看看
  const cur = useSyncExternalStore(subscribe, () => snap);
  const heldKey = (cur.state?.sys ?? [])
    .filter((s) => s.held_at)
    .map((s) => `${s.sys}@${s.held_at}`)
    .join(',');
  useEffect(() => {
    if (!enabled || !isAdmin || !heldKey || owner !== userId) return;
    const seenKey = `dzf-stock-held-seen:${userId}`;
    let seen = '';
    try {
      seen = sessionStorage.getItem(seenKey) ?? '';
    } catch {
      /* ignore */
    }
    const fresh = heldKey.split(',').filter((k) => !seen.split(',').includes(k));
    if (!fresh.length) return;
    try {
      sessionStorage.setItem(seenKey, [...new Set([...seen.split(','), ...fresh])].filter(Boolean).join(','));
    } catch {
      /* ignore */
    }
    const st = useStore.getState();
    const names = fresh.map((k) => stockSysName(k.split('@')[0], i18n.language)).join('、');
    st.pushToast({
      title: i18n.t('stockAlert.heldToast', { sys: names }),
      body: i18n.t('stockAlert.heldToastBody'),
      kind: 'error',
      ms: 20000,
      action: {
        label: i18n.t('stockAlert.open'),
        run: () => {
          useStore.getState().setView('warehouse');
          useStore.getState().setWhTab('alerts');
        },
      },
    });
  }, [enabled, isAdmin, heldKey, userId]);
}

export interface StockAlertsApi extends StockAlertsSnapshot {
  reload(): Promise<void>;
  /** 现在检查（手动）；返回结果，出错抛 */
  checkNow(force?: StockSys[]): Promise<StockAlertResult | null | 'skip'>;
  /** 规则编辑要用的库存合计：没有、或者数据换过了就取一份 */
  loadLevels(): Promise<void>;
  saveRule(rule: StockAlertRuleInput): Promise<void>;
  deleteRule(id: string): Promise<void>;
  setTeam(teamId: string | null): Promise<void>;
  /** 管理员：默认够卖天数（0 = 默认不按天数） */
  setCover(days: number): Promise<void>;
}

export function useStockAlerts(): StockAlertsApi {
  const repo = useStore((s) => s.repo);
  const me = useStore((s) => s.me);
  const userId = me?.id ?? '';
  const cur = useSyncExternalStore(subscribe, () => snap);
  const mine = owner === userId ? cur : EMPTY;

  const reload = useCallback(() => reloadStockAlerts(repo, userId), [repo, userId]);
  const checkNow = useCallback((force: StockSys[] = []) => checkStockAlerts(repo, userId, force), [repo, userId]);
  const loadLevels = useCallback(async () => {
    own(userId);
    const md5 = snap.state?.config?.md5 ?? '';
    if (snap.levels && snap.levelsMd5 === md5) return;
    const levels = await repo.loadStockLevels();
    if (owner === userId) put({ levels, levelsMd5: md5 });
  }, [repo, userId]);
  const saveRule = useCallback(
    async (rule: StockAlertRuleInput) => {
      await repo.saveStockAlertRule(rule, me?.name ?? '');
      await reloadStockAlerts(repo, userId);
    },
    [repo, userId, me?.name],
  );
  const deleteRule = useCallback(
    async (id: string) => {
      await repo.deleteStockAlertRule(id);
      await reloadStockAlerts(repo, userId);
    },
    [repo, userId],
  );
  const setTeam = useCallback(
    async (teamId: string | null) => {
      await repo.setStockAlertTeam(teamId);
      await reloadStockAlerts(repo, userId);
    },
    [repo, userId],
  );
  const setCover = useCallback(
    async (days: number) => {
      await repo.setStockAlertCover(days);
      await reloadStockAlerts(repo, userId);
    },
    [repo, userId],
  );
  return useMemo(
    () => ({ ...mine, reload, checkNow, loadLevels, saveRule, deleteRule, setTeam, setCover }),
    [mine, reload, checkNow, loadLevels, saveRule, deleteRule, setTeam, setCover],
  );
}

/** 现在有几条预警（「仓库」页签上的数字） */
export function useStockAlertCount(): number {
  const userId = useStore((s) => s.me?.id ?? '');
  const cur = useSyncExternalStore(subscribe, () => snap);
  return owner === userId && cur.state?.ready ? cur.state.alerts.length : 0;
}
