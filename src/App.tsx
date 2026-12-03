import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from './lib/store';
import { startScheduler } from './lib/scheduler';
import { useOccurrences } from './lib/useData';
import { useBackButton } from './lib/useBackButton';
import { isTauri, listenAlertActions, listenTrayCommands, showMainWindow } from './lib/tauri';
import { Rail } from './components/Rail';
import { Sidebar } from './components/Sidebar';
import { AgendaView } from './components/AgendaView';
import { BoardView } from './components/BoardView';
import { DetailPanel } from './components/DetailPanel';
import { ReminderModal } from './components/ReminderModal';
import { StationPicker } from './components/StationPicker';
import { ImageViewer } from './components/ImageViewer';
import { DiscussionModal } from './components/DiscussionModal';
import { Toasts } from './components/Toasts';
import { DiscussionBubble } from './components/DiscussionBubble';
import { ConfirmDialog } from './components/ConfirmDialog';
import { LoginView } from './views/LoginView';
import { SettingsView } from './views/SettingsView';
import { AlertView } from './views/AlertView';
import { DiscussionsView } from './views/DiscussionsView';
import { WarehouseView } from './views/WarehouseView';
import { useDiscussions } from './lib/useDiscussions';
import { useStockAlertWatcher } from './lib/useStockAlerts';
import { IconCalendar, IconChat, IconList, IconPlus, IconSliders, IconUser, IconWarehouse } from './components/Icons';

export default function App() {
  const isAlert = typeof window !== 'undefined' && window.location.hash.startsWith('#/alert');
  const init = useStore((s) => s.init);
  useEffect(() => {
    if (!isAlert) void init();
  }, [init, isAlert]);
  if (isAlert) return <AlertView />;
  return <Shell />;
}

function Shell() {
  const { t } = useTranslation();
  const authReady = useStore((s) => s.authReady);
  const session = useStore((s) => s.session);
  const me = useStore((s) => s.me);
  const loaded = useStore((s) => s.loaded);
  const mode = useStore((s) => s.mode);
  const fromCache = useStore((s) => s.fromCache);
  const view = useStore((s) => s.view);
  const setView = useStore((s) => s.setView);
  const showNew = useStore((s) => s.showNew);
  const openNew = useStore((s) => s.openNew);
  const select = useStore((s) => s.select);
  const updateReady = useStore((s) => s.updateReady);
  const checkUpdate = useStore((s) => s.checkUpdate);
  const applyUpdate = useStore((s) => s.applyUpdate);
  const discussionModal = useStore((s) => s.discussionModal);
  const openNewDiscussion = useStore((s) => s.openNewDiscussion);
  const discussionsReady = useStore((s) => s.discussionsReady);
  const { unreadTotal } = useDiscussions();
  // 「仓库」第一次打开后一直挂着（切走只是藏起来）：回来时网页和 3D 不用重新加载
  const [warehouseSeen, setWarehouseSeen] = useState(false);
  if (view === 'warehouse' && !warehouseSeen) setWarehouseSeen(true);

  // 安卓返回键：关掉当前这一层，而不是退出应用
  useBackButton();

  const now = new Date();
  const from = useMemo(() => new Date(now.getTime() - 30 * 86400000), [now.getDate()]); // eslint-disable-line react-hooks/exhaustive-deps
  const to = useMemo(() => new Date(now.getTime() + 1 * 86400000), [now.getDate()]); // eslint-disable-line react-hooks/exhaustive-deps
  const occs = useOccurrences(from, to, false);
  const overdue = occs.filter((o) => o.isOverdue && !o.snoozedUntil).length;

  const ready = session && loaded && me && me.active;
  // 库存预警：后台每 10 分钟问一次 SKU 工具有没有新同步的库存，有就交给数据库算（新预警由数据库建提醒派给班组）
  useStockAlertWatcher(!!ready);

  // 自动更新：启动后查一次，之后每 6 小时查一次，新版本在后台下好，
  // 装不装由用户点顶部那条提示决定（Windows 上安装会关掉应用，不能说装就装）。
  useEffect(() => {
    if (!isTauri() || !ready) return;
    const tick = () => void checkUpdate();
    const first = window.setTimeout(tick, 20000);
    const timer = window.setInterval(tick, 6 * 3600 * 1000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [ready, checkUpdate]);

  useEffect(() => {
    if (!ready) return;
    const stop = startScheduler();
    let unAlert: (() => void) | undefined;
    let unTray: (() => void) | undefined;
    void listenAlertActions((a) => {
      const st = useStore.getState();
      const all = occs;
      const o = all.find((x) => x.key === a.key);
      if (!o) return;
      if (a.type === 'complete') st.requestComplete(o);
      else if (a.type === 'snooze') void st.snooze(o, a.minutes ?? 10);
      else {
        st.select(o.key);
        void showMainWindow();
      }
    }).then((u) => (unAlert = u));
    void listenTrayCommands((cmd) => {
      if (cmd === 'mute-1h') useStore.getState().muteFor(60);
    }).then((u) => (unTray = u));
    return () => {
      stop();
      unAlert?.();
      unTray?.();
    };
  }, [ready, occs]);

  if (!authReady) return <div className="login" />;
  if (!ready) return <LoginView />;

  const isDiscuss = view === 'discussions';
  const isWarehouse = view === 'warehouse';
  const noDetail = view === 'settings' || isDiscuss || isWarehouse;
  return (
    <div className={`app ${isDiscuss ? 'discuss' : isWarehouse ? 'warehouse' : noDetail ? 'no-detail' : ''}`}>
      {updateReady ? (
        <div className="banner update">
          {t('app.updateReady', { v: updateReady })}
          <button className="banner-btn" onClick={() => void applyUpdate()}>
            {t('app.updateRestart')}
          </button>
        </div>
      ) : (
        <div className={`banner ${fromCache ? 'warn' : ''}`}>{mode === 'demo' ? t('app.demoBanner') : fromCache ? t('app.offline') : ''}</div>
      )}
      <Rail overdue={overdue} unreadDiscussions={unreadTotal} />
      {!isDiscuss && !isWarehouse && <Sidebar />}
      {view === 'calendar' && <AgendaView />}
      {view === 'board' && <BoardView />}
      {isDiscuss && <DiscussionsView />}
      {view === 'settings' && <SettingsView />}
      {warehouseSeen && <WarehouseView active={isWarehouse} />}
      {!noDetail && <DetailPanel />}
      {!noDetail && (
        <button className="fab" aria-label={t('actions.new')} onClick={openNew}>
          <IconPlus size={22} />
        </button>
      )}
      {isDiscuss && discussionsReady && (
        <button className="fab" aria-label={t('discuss.new')} onClick={openNewDiscussion}>
          <IconPlus size={22} />
        </button>
      )}
      <nav className="tabbar" aria-label="mobile">
        <button className={view === 'calendar' ? 'active' : ''} onClick={() => { select(null); setView('calendar'); }}>
          <IconCalendar size={20} />
          <span className="tab-lbl">{t('nav.today')}</span>
        </button>
        <button className={view === 'board' ? 'active' : ''} onClick={() => { select(null); setView('board'); }}>
          <IconList size={20} />
          <span className="tab-lbl">{t('nav.board')}</span>
        </button>
        <button data-bubble-anchor className={isDiscuss ? 'active' : ''} onClick={() => { select(null); setView('discussions'); }}>
          <span className="tab-ic">
            <IconChat size={20} />
            {unreadTotal > 0 && <span className="badge">{unreadTotal}</span>}
          </span>
          <span className="tab-lbl">{t('nav.discussions')}</span>
        </button>
        <button className={isWarehouse ? 'active' : ''} onClick={() => { select(null); setView('warehouse'); }}>
          <IconWarehouse size={20} />
          <span className="tab-lbl">{t('nav.warehouse')}</span>
        </button>
        <button className={view === 'settings' ? 'active' : ''} onClick={() => { select(null); setView('settings'); }}>
          <IconSliders size={20} />
          <span className="tab-lbl">{t('nav.settings')}</span>
        </button>
        <button onClick={() => { useStore.getState().setSettingsTab('general'); select(null); setView('settings'); }}>
          <IconUser size={20} />
          <span className="tab-lbl">{t('nav.mine')}</span>
        </button>
      </nav>
      {showNew && <ReminderModal />}
      {discussionModal && <DiscussionModal />}
      <StationPicker />
      <ImageViewer />
      <Toasts />
      <DiscussionBubble />
      <ConfirmDialog />
      {isTauri() && null}
    </div>
  );
}
