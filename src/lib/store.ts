import { create } from 'zustand';
import type { Repo, Session, Snapshot } from './repo';
import { SupabaseRepo, hasSupabaseConfig } from './repo';
import { DemoRepo } from './demo';
import {
  DEFAULT_SETTINGS,
  type Assignee,
  type Attachment,
  type Completion,
  type DiscussionComment,
  type DiscussionFile,
  type DiscussionInput,
  type Occurrence,
  type Profile,
  type Reminder,
  type ReminderInput,
  type Settings,
  type Snooze,
  type Submission,
  type Team,
  type TeamMembership,
} from './types';
import { normalizeSkin } from './skins';
import { shrinkImage } from './images';
import { readCache, readQueue, writeCache, writeQueue, type QueuedOp } from './cache';
import { dismissAlert, downloadUpdate, errorText, installUpdate, setAutostart, showMainWindow, type UpdateState } from './tauri';
import { hasSubmitted } from './occurrences';
import { ts } from './discussions';
import { reminderTitle } from './reminderText';
import { MAX_UPLOAD_MB, type FileBucket } from './repo';
import i18n from '../i18n';

export type View = 'calendar' | 'board' | 'discussions' | 'settings' | 'warehouse';
/** 「仓库」页的页签：SKU 查询 / 3D 仓库（网站嵌在框里）/ 盘点 / 整理 / 预警（应用自己的） */
export type WarehouseTab = 'lookup' | '3d' | 'stocktake' | 'tidy' | 'alerts';
/** 盘点页的位置：打开的是哪次盘点、哪条通道、相机开着没有（安卓返回键一层层关） */
export interface StocktakeNav {
  stTake: string | null;
  stAisle: string | null;
  stCamera: boolean;
}

/** 整理页的几层（安卓返回键一层层关）：打开的任务（任务 id，或者 'loc:库位号' = 扫到的不在清单里的库位）、相机、生成移库文件的弹窗 */
/** 应用自己的确认框（不用浏览器的 window.confirm：Mac 桌面版的内核不弹它，直接当成点了「取消」） */
export interface ConfirmRequest {
  id: number;
  /** 问的那句话 */
  body: string;
  /** 「确定」那个按钮上的字（默认「确定」），最好直接写要做的事：删除 / 不搬了 … */
  ok?: string;
  /** 「取消」那个按钮上的字（默认「取消」） */
  cancel?: string;
  /** 确定按钮用红色（删除、取消这类收不回来的操作） */
  danger?: boolean;
}

export interface TidyNav {
  /** 打开着的任务（任务 id），或者扫到的、不在清单里的库位（'loc:B2-05-06-02'） */
  tdOpen: string | null;
  tdCamera: boolean;
  tdExport: boolean;
  /** 「批量取消」的弹窗 */
  tdBulk: boolean;
}

const NAV_KEY = 'dzf-warehouse-nav-v1';
/** 刷新 / PWA 自动更新后回到原来的页签、盘点和通道（同一个标签页里，sessionStorage） */
function loadNav(): { whTab: WarehouseTab; stTake: string | null; stAisle: string | null } {
  try {
    const raw = sessionStorage.getItem(NAV_KEY);
    if (raw) {
      const n = JSON.parse(raw) as { whTab?: string; stTake?: string | null; stAisle?: string | null };
      const whTab = n.whTab === '3d' || n.whTab === 'stocktake' || n.whTab === 'tidy' || n.whTab === 'alerts' ? n.whTab : 'lookup';
      return { whTab, stTake: n.stTake ?? null, stAisle: n.stTake ? (n.stAisle ?? null) : null };
    }
  } catch {
    /* ignore */
  }
  return { whTab: 'lookup', stTake: null, stAisle: null };
}
function saveNav(n: { whTab: WarehouseTab; stTake: string | null; stAisle: string | null }) {
  try {
    sessionStorage.setItem(NAV_KEY, JSON.stringify(n));
  } catch {
    /* ignore */
  }
}
export type DiscussionTab = 'open' | 'closed';
/** 新建 / 编辑讨论的弹窗 */
export type DiscussionModal = { mode: 'new' } | { mode: 'edit'; id: string };
export type Filter = 'all' | 'mine' | 'created' | `team:${string}`;
export type SettingsTab = 'general' | 'notifications' | 'accounts' | 'sync' | 'about';

export interface Toast {
  id: string;
  title: string;
  body: string;
  kind: 'info' | 'error' | 'reminder';
  occurrenceKey?: string;
  /** 提示条上的一个按钮（比如「在文件夹里显示」），点了就收起 */
  action?: { label: string; run: () => void };
  /** 多久自己收起（毫秒）；不填：提醒 3 分钟，其他 6 秒 */
  ms?: number;
}

/** 提醒栏没人点多久后自动收起（毫秒）；错误 / 信息类的还是 6 秒 */
export const REMINDER_TOAST_MS = 3 * 60000;

/** 完成留言最多多少字（太长的截掉；前后空白去掉，中间的换行保留） */
export const COMPLETION_NOTE_MAX = 500;
export function cleanNote(note: string | undefined): string {
  return (note ?? '').trim().slice(0, COMPLETION_NOTE_MAX);
}

const SETTINGS_KEY = 'dzf-reminder-settings-v1';

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const s = { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<Settings>) };
      return { ...s, skin: normalizeSkin(s.skin) };
    }
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_SETTINGS };
}

function makeRepo(): Repo {
  return hasSupabaseConfig() ? new SupabaseRepo() : new DemoRepo();
}

/** 看大图：一组图片 + 当前第几张（全局一层，安卓返回键先关它） */
export interface ViewerState {
  images: { bucket: FileBucket; path: string; name: string }[];
  index: number;
}

interface State extends Snapshot {
  repo: Repo;
  mode: 'supabase' | 'demo';
  session: Session | null;
  authReady: boolean;
  me: Profile | null;
  loaded: boolean;
  fromCache: boolean;
  online: boolean;
  lastSync: Date | null;
  error: string | null;
  settings: Settings;
  mutedUntil: Date | null;
  updateReady: string | null; // 新版本已经下载好，等用户点重启
  /** 检查更新进行到哪一步（关于页显示进度 / 失败原因） */
  update: UpdateState;

  // UI
  view: View;
  filter: Filter;
  selectedKey: string | null;
  showNew: boolean;
  editReminderId: string | null;
  settingsTab: SettingsTab;
  toasts: Toast[];
  pendingComplete: Occurrence | null; // 工位模式：等待选择完成人
  pendingFiles: File[]; // 需要回传的提醒：选好的文件先放这里，等选完是谁再一起传
  pendingNote: string; // 工位模式：完成时写的留言，等选完是谁再一起存
  uploading: boolean;
  /** 多个文件上传时的进度（按钮上显示「上传中 2/5」） */
  uploadProgress: { done: number; total: number } | null;
  viewer: ViewerState | null;
  calendarAnchor: Date; // 日历当前显示的起始日
  mobileDetailOpen: boolean;
  /** 讨论：当前打开的是哪个；列表看「进行中」还是「已结束」；新建 / 编辑弹窗 */
  discussionId: string | null;
  discussionTab: DiscussionTab;
  discussionModal: DiscussionModal | null;
  /** 从日历点开的讨论：关掉（× / 返回键）时回到日历，而不是停在讨论列表 */
  discussionReturn: View | null;
  whTab: WarehouseTab;
  stTake: string | null;
  stAisle: string | null;
  stCamera: boolean;
  tdOpen: string | null;
  tdCamera: boolean;
  tdExport: boolean;
  tdBulk: boolean;
  /** 正在问的确认框（一次只有一个） */
  confirm: ConfirmRequest | null;

  // actions
  init(): Promise<void>;
  reload(): Promise<void>;
  signOut(): Promise<void>;
  setView(v: View): void;
  setWhTab(t: WarehouseTab): void;
  setStNav(patch: Partial<StocktakeNav>): void;
  setTdNav(patch: Partial<TidyNav>): void;
  setFilter(f: Filter): void;
  select(key: string | null): void;
  openNew(): void;
  openEdit(id: string): void;
  closeModal(): void;
  openViewer(v: ViewerState): void;
  closeViewer(): void;
  /** 弹应用自己的确认框，答了才返回（true = 确定）。上一个还没答就问新的：旧的算「取消」 */
  askConfirm(req: Omit<ConfirmRequest, 'id'> | string): Promise<boolean>;
  answerConfirm(yes: boolean): void;
  setSettingsTab(t: SettingsTab): void;
  setCalendarAnchor(d: Date): void;
  updateSettings(patch: Partial<Settings>): void;
  pushToast(t: Omit<Toast, 'id'>): void;
  dismissToast(id: string): void;
  /** 右下角的提醒栏全部关掉（提醒本身不动，逾期到下一次重复时还会再弹） */
  clearToasts(): void;
  muteFor(minutes: number): void;
  /** 后台查新版本并下好（桌面版才有；网页版自动跳过） */
  checkUpdate(): Promise<string | null>;
  /** 安装下好的新版本并重启 */
  applyUpdate(): Promise<void>;

  /** files = 新建时挂的附件（照片会先压到长边 2560px） */
  createReminder(input: ReminderInput, files?: File[]): Promise<void>;
  /** files = 新加的附件；removeAttachments = 编辑时点掉的旧附件（保存时才真的删） */
  updateReminder(id: string, input: ReminderInput, files?: File[], removeAttachments?: Attachment[]): Promise<void>;
  /** 逐个上传附件，返回没传上去的文件名（内部用） */
  attachFiles(reminderId: string, files: File[]): Promise<string[]>;
  deleteAttachment(a: Attachment): Promise<void>;
  deleteReminder(id: string): Promise<void>;
  /** 点「完成」：工位模式先选人；需要回传的提醒没交文件就先打开详情 */
  /** note = 完成时的留言（可选，存进完成记录，能看到这条提醒的人都看得到） */
  requestComplete(o: Occurrence, files?: File[], note?: string): void;
  /** 返回 true = 已完成（或断网已排队）；文件没传上去 / 还没交文件就是 false */
  complete(o: Occurrence, actorName?: string, files?: File[], note?: string): Promise<boolean>;
  uncomplete(o: Occurrence): Promise<void>;
  /** 只上传文件，不标记完成（已完成后再补一份也走这里） */
  uploadSubmission(o: Occurrence, files: File[], actorName?: string): Promise<boolean>;
  deleteSubmission(s: Submission): Promise<void>;
  snooze(o: Occurrence, minutes: number): Promise<void>;
  cancelPendingComplete(): void;

  // 讨论
  /** from = 从哪一页点进来的（日历）：关掉讨论时回到那一页 */
  openDiscussion(id: string | null, from?: View): void;
  setDiscussionTab(tab: DiscussionTab): void;
  openNewDiscussion(): void;
  openEditDiscussion(id: string): void;
  closeDiscussionModal(): void;
  /** files = 正文附件（照片先压到长边 2560px）；成功后直接打开这个讨论 */
  createDiscussion(input: DiscussionInput, files?: File[]): Promise<boolean>;
  updateDiscussion(id: string, input: DiscussionInput, files?: File[], removeFiles?: DiscussionFile[]): Promise<boolean>;
  /** 逐个上传正文附件，返回没传上去的文件名（内部用） */
  attachDiscussionFiles(discussionId: string, files: File[]): Promise<string[]>;
  deleteDiscussionFile(f: DiscussionFile): Promise<void>;
  /** 结束（只有发起人）：变只读，可带一句结论 */
  closeDiscussion(id: string, conclusion: string): Promise<boolean>;
  reopenDiscussion(id: string): Promise<void>;
  deleteDiscussion(id: string): Promise<void>;
  /** 发留言（可带附件）；返回 true = 发出去了，false = 没发出去（输入框里的内容保留） */
  postComment(discussionId: string, body: string, files: File[], authorName: string): Promise<boolean>;
  deleteComment(c: DiscussionComment, files: DiscussionFile[]): Promise<void>;
  /** 标记读到了 at（讨论的 last_activity_at） */
  markDiscussionRead(id: string, at: string): void;

  adminUpdateProfile(id: string, patch: Partial<Profile>): Promise<void>;
  /** 设置某人的兼任班组（不含主班组） */
  adminSetMemberships(id: string, teamIds: string[]): Promise<void>;
  /** 移出成员（记录保留）/ 恢复；返回是否成功 */
  adminRemoveMember(id: string): Promise<boolean>;
  adminRestoreMember(id: string): Promise<boolean>;
  adminUpsertTeam(team: Partial<Team> & { name_zh: string; name_de: string; color: string }): Promise<void>;
  adminDeleteTeam(id: string): Promise<void>;
  setMyLang(lang: Settings['lang']): Promise<void>;
}

let unsubscribeRealtime: (() => void) | null = null;

/** 保存讨论失败时给人看的原因：数据库还没升级（没跑 0007）就直接说清楚 */
/** 移出 / 恢复成员的报错换成看得懂的话：迁移 0012 还没跑（函数找不到）、至少要留一名管理员 */
function memberError(e: unknown): string {
  const err = e as { code?: string; message?: string };
  const msg = err?.message ?? String(e);
  if (err?.code === 'PGRST202' || (/admin_(remove|restore)_member/.test(msg) && /(could not find|does not exist|schema cache)/i.test(msg))) return i18n.t('settings.needMigration0012');
  if (/at least one active admin/i.test(msg)) return i18n.t('settings.lastAdmin');
  return msg;
}

function discussionError(e: unknown): string {
  if ((e as { code?: string })?.code === 'DZF_NEED_0007') return i18n.t('discuss.needMigrationDue');
  return (e as Error)?.message ?? String(e);
}

// 确认框：等着回答的那个 Promise 的 resolve（不放进 state，函数不好比对）
let confirmSeq = 0;
let confirmResolve: ((yes: boolean) => void) | null = null;

/** 组件里直接用：if (await askConfirm({ body, ok, danger })) … */
export const askConfirm = (req: Omit<ConfirmRequest, 'id'> | string): Promise<boolean> => useStore.getState().askConfirm(req);

export const useStore = create<State>((set, get) => ({
  repo: makeRepo(),
  mode: hasSupabaseConfig() ? 'supabase' : 'demo',
  session: null,
  authReady: false,
  me: null,
  loaded: false,
  fromCache: false,
  online: typeof navigator !== 'undefined' ? navigator.onLine : true,
  lastSync: null,
  error: null,
  settings: loadSettings(),
  mutedUntil: null,
  updateReady: null,
  update: { phase: 'idle' },
  teams: [],
  profiles: [],
  reminders: [],
  assignees: [],
  completions: [],
  snoozes: [],
  submissions: [],
  memberships: [],
  discussions: [],
  discussionMembers: [],
  comments: [],
  discussionFiles: [],
  discussionReads: [],
  discussionsReady: true,

  view: 'calendar',
  filter: 'all',
  selectedKey: null,
  showNew: false,
  editReminderId: null,
  settingsTab: 'general',
  toasts: [],
  pendingComplete: null,
  pendingFiles: [],
  pendingNote: '',
  uploading: false,
  uploadProgress: null,
  attachments: [],
  viewer: null,
  calendarAnchor: new Date(),
  mobileDetailOpen: false,
  discussionId: null,
  discussionTab: 'open',
  discussionModal: null,
  discussionReturn: null,
  ...loadNav(),
  stCamera: false,
  tdOpen: null,
  tdCamera: false,
  tdExport: false,
  tdBulk: false,
  confirm: null,

  async init() {
    const { repo, settings } = get();
    void i18n.changeLanguage(settings.lang);
    window.addEventListener('online', () => {
      set({ online: true });
      void get().reload();
    });
    window.addEventListener('offline', () => set({ online: false }));

    const applySession = async (s: Session | null) => {
      set({ session: s, authReady: true });
      if (s) {
        await get().reload();
        unsubscribeRealtime?.();
        unsubscribeRealtime = repo.subscribe(() => void get().reload());
      } else {
        unsubscribeRealtime?.();
        unsubscribeRealtime = null;
        set({
          me: null,
          loaded: false,
          reminders: [],
          assignees: [],
          completions: [],
          snoozes: [],
          submissions: [],
          memberships: [],
          attachments: [],
          discussions: [],
          discussionMembers: [],
          comments: [],
          discussionFiles: [],
          discussionReads: [],
          discussionId: null,
          discussionModal: null,
        });
      }
    };
    repo.onAuthChange((s) => void applySession(s));
    const s = await repo.getSession();
    await applySession(s);
    if (settings.autostart) void setAutostart(true);
  },

  async reload() {
    const { repo, session } = get();
    if (!session) return;
    try {
      const snap = await repo.loadAll();
      // 离线队列重放
      const queue = await readQueue();
      if (queue.length && get().online) {
        const remaining: QueuedOp[] = [];
        for (const op of queue) {
          try {
            if (op.kind === 'completion') await repo.addCompletion(op.payload as Omit<Completion, 'id' | 'completed_at'>);
            else await repo.setSnooze(op.payload as Omit<Snooze, 'id'>);
          } catch {
            remaining.push(op);
          }
        }
        await writeQueue(remaining);
      }
      const me = snap.profiles.find((p) => p.id === session.userId) ?? null;
      // 打开着的讨论被删了 / 看不到了：关掉
      const did = get().discussionId;
      const gone = !!did && !snap.discussions.some((d) => d.id === did);
      set({ ...snap, me, loaded: true, fromCache: false, lastSync: new Date(), error: null, online: true, ...(gone ? { discussionId: null, discussionReturn: null } : {}) });
      void writeCache(snap);
      if (me && me.lang !== get().settings.lang && repo.mode === 'supabase') {
        // 服务器上的语言偏好优先（换电脑也一致）
        get().updateSettings({ lang: me.lang });
      }
    } catch (e) {
      const cached = await readCache();
      if (cached && !get().loaded) {
        const me = cached.snapshot.profiles.find((p) => p.id === session.userId) ?? null;
        set({ ...cached.snapshot, me, loaded: true, fromCache: true, lastSync: new Date(cached.savedAt) });
      }
      set({ error: (e as Error).message ?? String(e), online: navigator.onLine });
    }
  },

  async signOut() {
    await get().repo.signOut();
  },

  setView(view) {
    set({ view, mobileDetailOpen: false, discussionReturn: null, stCamera: false, tdCamera: false });
  },
  setWhTab(whTab) {
    set({ whTab, stCamera: false, tdCamera: false });
    const { stTake, stAisle } = get();
    saveNav({ whTab, stTake, stAisle });
  },
  setStNav(patch) {
    const cur = get();
    const next = { stTake: cur.stTake, stAisle: cur.stAisle, stCamera: cur.stCamera, ...patch };
    // 换了盘点 / 关了盘点：通道跟着清掉
    if ('stTake' in patch && patch.stTake !== cur.stTake && !('stAisle' in patch)) next.stAisle = null;
    if (!next.stTake) next.stAisle = null;
    set(next);
    saveNav({ whTab: cur.whTab, stTake: next.stTake, stAisle: next.stAisle });
  },
  setTdNav(patch) {
    set(patch);
  },
  setFilter(filter) {
    set({ filter });
  },
  select(selectedKey) {
    // 从通知 / 提醒小窗点「查看」时可能正停在设置、讨论或仓库页：那里没有提醒详情，先切回日历
    const v = get().view;
    set({ selectedKey, mobileDetailOpen: !!selectedKey, ...(selectedKey && (v === 'settings' || v === 'discussions' || v === 'warehouse') ? { view: 'calendar' as View } : {}) });
  },
  openNew() {
    set({ showNew: true, editReminderId: null });
  },
  openEdit(id) {
    set({ showNew: true, editReminderId: id });
  },
  openViewer(viewer) {
    set({ viewer });
  },
  closeViewer() {
    set({ viewer: null });
  },
  askConfirm(req) {
    confirmResolve?.(false);
    return new Promise<boolean>((resolve) => {
      confirmResolve = resolve;
      set({ confirm: { ...(typeof req === 'string' ? { body: req } : req), id: ++confirmSeq } });
    });
  },
  answerConfirm(yes) {
    const resolve = confirmResolve;
    confirmResolve = null;
    set({ confirm: null });
    resolve?.(yes);
  },
  closeModal() {
    set({ showNew: false, editReminderId: null });
  },
  setSettingsTab(settingsTab) {
    set({ settingsTab });
  },
  setCalendarAnchor(calendarAnchor) {
    set({ calendarAnchor });
  },
  updateSettings(patch) {
    const settings = { ...get().settings, ...patch };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    set({ settings });
    if (patch.lang) void i18n.changeLanguage(patch.lang);
    if (patch.autostart !== undefined) void setAutostart(patch.autostart);
  },
  pushToast(t) {
    const id = Math.random().toString(36).slice(2);
    // 同一条提醒（同一次发生）只留一条：提前 → 到点 → 逾期每次重复都是替换旧的那条，不往上叠
    const rest = t.occurrenceKey ? get().toasts.filter((x) => x.occurrenceKey !== t.occurrenceKey) : get().toasts;
    set({ toasts: [...rest, { ...t, id }] });
    // 提醒栏没人点也会自己收起（逾期到下一次重复时再弹）；日历、侧栏、托盘角标照样显示逾期
    window.setTimeout(() => get().dismissToast(id), t.ms ?? (t.kind === 'reminder' ? REMINDER_TOAST_MS : 6000));
  },
  dismissToast(id) {
    if (get().toasts.some((t) => t.id === id)) set({ toasts: get().toasts.filter((t) => t.id !== id) });
  },
  clearToasts() {
    set({ toasts: [] });
  },
  muteFor(minutes) {
    set({ mutedUntil: new Date(Date.now() + minutes * 60000) });
  },

  async checkUpdate() {
    const v = await downloadUpdate((u) => set(u.phase === 'ready' ? { update: u, updateReady: u.version } : { update: u }));
    if (v) set({ updateReady: v });
    return v;
  },

  async applyUpdate() {
    try {
      await installUpdate();
    } catch (e) {
      // 安装程序没起来（比如被杀毒拦了）：告诉用户，别让「重启更新」点了没反应
      set({ update: { phase: 'error', message: errorText(e), at: Date.now() } });
      get().pushToast({ title: i18n.t('settings.updateFailed'), body: errorText(e), kind: 'error' });
    }
  },

  async createReminder(input, files = []) {
    const { repo, session } = get();
    if (!session) return;
    if (files.length && (!get().online || !navigator.onLine)) {
      get().pushToast({ title: i18n.t('errors.needOnline'), body: '', kind: 'error' });
      return;
    }
    try {
      const id = await repo.createReminder(input, session.userId);
      const failed = await get().attachFiles(id, files);
      set({ showNew: false, editReminderId: null });
      await get().reload();
      if (failed.length) get().pushToast({ title: i18n.t('errors.attachFailed', { count: failed.length }), body: failed.join('、'), kind: 'error' });
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },

  async updateReminder(id, input, files = [], removeAttachments = []) {
    if ((files.length || removeAttachments.length) && (!get().online || !navigator.onLine)) {
      get().pushToast({ title: i18n.t('errors.needOnline'), body: '', kind: 'error' });
      return;
    }
    try {
      const { repo } = get();
      await repo.updateReminder(id, input);
      for (const a of removeAttachments) await repo.removeAttachment(a);
      if (removeAttachments.length) {
        const gone = new Set(removeAttachments.map((a) => a.id));
        set({ attachments: get().attachments.filter((a) => !gone.has(a.id)) });
      }
      const failed = await get().attachFiles(id, files);
      set({ showNew: false, editReminderId: null });
      await get().reload();
      if (failed.length) get().pushToast({ title: i18n.t('errors.attachFailed', { count: failed.length }), body: failed.join('、'), kind: 'error' });
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },

  async attachFiles(reminderId, files) {
    const { repo, session } = get();
    if (!files.length || !session) return [];
    const failed: string[] = [];
    set({ uploading: true, uploadProgress: { done: 0, total: files.length } });
    try {
      for (const [i, f] of files.entries()) {
        try {
          const ready = await shrinkImage(f);
          if (ready.size > MAX_UPLOAD_MB * 1024 * 1024) throw new Error(i18n.t('errors.tooLarge', { n: MAX_UPLOAD_MB }));
          const row = await repo.addAttachment(reminderId, session.userId, ready);
          set({ attachments: [...get().attachments, row] });
        } catch (e) {
          console.warn('attachment failed', f.name, e);
          failed.push(f.name);
        }
        set({ uploadProgress: { done: i + 1, total: files.length } });
      }
    } finally {
      set({ uploading: false, uploadProgress: null });
    }
    return failed;
  },

  async deleteAttachment(a) {
    try {
      await get().repo.removeAttachment(a);
      set({ attachments: get().attachments.filter((x) => x.id !== a.id) });
      await get().reload();
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },

  async deleteReminder(id) {
    try {
      await get().repo.deleteReminder(id);
      set({ selectedKey: null, showNew: false, editReminderId: null });
      await get().reload();
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },

  requestComplete(o, files, note) {
    const { me, session } = get();
    if (!me || !session) return;
    // 需要回传文件：没带文件、也没交过 → 打开详情让他上传（工位模式没选人之前只能按「有没有任何人交过」粗判，选人后再严格判）
    if (o.reminder.require_upload && !files?.length && !hasSubmitted(o, session.userId) && !(me.is_station && o.submissions.length)) {
      set({ selectedKey: o.key, mobileDetailOpen: true, view: get().view === 'settings' || get().view === 'warehouse' ? 'calendar' : get().view });
      get().pushToast({ title: i18n.t('submit.needUploadToast'), body: reminderTitle(o.reminder, get().settings.lang), kind: 'info' });
      void showMainWindow();
      return;
    }
    if (me.is_station) set({ pendingComplete: o, pendingFiles: files ?? [], pendingNote: note ?? '' });
    else void get().complete(o, undefined, files, note);
  },

  cancelPendingComplete() {
    set({ pendingComplete: null, pendingFiles: [], pendingNote: '' });
  },

  async uploadSubmission(o, files, actorName) {
    const { repo, session, online } = get();
    if (!session) return false;
    if (!online || !navigator.onLine) {
      get().pushToast({ title: i18n.t('errors.needOnline'), body: '', kind: 'error' });
      return false;
    }
    set({ uploading: true, uploadProgress: { done: 0, total: files.length } });
    try {
      // 照片先压到长边 2560px，压完再看有没有超 20 MB
      const ready: File[] = [];
      for (const f of files) ready.push(await shrinkImage(f));
      const big = ready.find((f) => f.size > MAX_UPLOAD_MB * 1024 * 1024);
      if (big) {
        get().pushToast({ title: i18n.t('errors.tooLarge', { n: MAX_UPLOAD_MB }), body: big.name, kind: 'error' });
        return false;
      }
      for (const [i, f] of ready.entries()) {
        const row = await repo.addSubmission(
          { reminder_id: o.reminder.id, occurrence_at: o.at.toISOString(), uploaded_by: session.userId, uploaded_by_name: actorName ?? '' },
          f,
        );
        set({ submissions: [...get().submissions, row], uploadProgress: { done: i + 1, total: ready.length } });
      }
      return true;
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.uploadFailed'), body: (e as Error).message, kind: 'error' });
      return false;
    } finally {
      set({ uploading: false, uploadProgress: null });
    }
  },

  async deleteSubmission(sub) {
    try {
      await get().repo.removeSubmission(sub);
      set({ submissions: get().submissions.filter((x) => x.id !== sub.id) });
      await get().reload();
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },

  async complete(o, actorName, files, note) {
    const { repo, session, online } = get();
    if (!session) return false;
    set({ pendingComplete: null, pendingFiles: [], pendingNote: '' });
    // 带了文件就先传（任何提醒都可以附文件完成）；没传成功就不算完成
    if (files?.length) {
      const ok = await get().uploadSubmission(o, files, actorName);
      if (!ok) return false;
    } else if (o.reminder.require_upload && !hasSubmitted(o, session.userId, actorName)) {
      get().pushToast({ title: i18n.t('submit.needUploadToast'), body: reminderTitle(o.reminder, get().settings.lang), kind: 'info' });
      set({ selectedKey: o.key, mobileDetailOpen: true });
      return false;
    }
    const row: Omit<Completion, 'id' | 'completed_at'> = {
      reminder_id: o.reminder.id,
      occurrence_at: o.at.toISOString(),
      completed_by: session.userId,
      completed_by_name: actorName ?? '',
      note: cleanNote(note),
    };
    // 乐观更新
    set({
      completions: [...get().completions, { ...row, id: 'local-' + Math.random().toString(36).slice(2), completed_at: new Date().toISOString() }],
      toasts: get().toasts.filter((t) => t.occurrenceKey !== o.key),
    });
    void dismissAlert(o.key);
    try {
      await repo.addCompletion(row);
      await get().reload();
      return true;
    } catch (e) {
      if (!online || !navigator.onLine) {
        const q = await readQueue();
        q.push({ id: Math.random().toString(36).slice(2), kind: 'completion', payload: row, queuedAt: new Date().toISOString() });
        await writeQueue(q);
        get().pushToast({ title: i18n.t('offline.queued'), body: '', kind: 'info' });
        return true;
      } else {
        get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
        await get().reload();
        return false;
      }
    }
  },

  async uncomplete(o) {
    const c = o.completion;
    if (!c) return;
    try {
      await get().repo.removeCompletion(c.id);
      await get().reload();
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },

  async snooze(o, minutes) {
    const { repo, session } = get();
    if (!session) return;
    const row: Omit<Snooze, 'id'> = {
      reminder_id: o.reminder.id,
      user_id: session.userId,
      occurrence_at: o.at.toISOString(),
      until: new Date(Date.now() + minutes * 60000).toISOString(),
    };
    set({ toasts: get().toasts.filter((t) => t.occurrenceKey !== o.key) });
    void dismissAlert(o.key);
    try {
      await repo.setSnooze(row);
      await get().reload();
    } catch {
      const q = await readQueue();
      q.push({ id: Math.random().toString(36).slice(2), kind: 'snooze', payload: row, queuedAt: new Date().toISOString() });
      await writeQueue(q);
      set({ snoozes: [...get().snoozes, { ...row, id: 'local-' + Math.random().toString(36).slice(2) }] });
    }
  },

  // -------------------------------------------------------------------------
  // 讨论
  // -------------------------------------------------------------------------
  openDiscussion(id, from) {
    if (id) {
      set({ discussionId: id, view: 'discussions', discussionReturn: from && from !== 'discussions' ? from : null, mobileDetailOpen: false });
      return;
    }
    const back = get().view === 'discussions' ? get().discussionReturn : null;
    set({ discussionId: null, discussionReturn: null, ...(back ? { view: back } : {}) });
  },
  setDiscussionTab(discussionTab) {
    set({ discussionTab });
  },
  openNewDiscussion() {
    set({ discussionModal: { mode: 'new' } });
  },
  openEditDiscussion(id) {
    set({ discussionModal: { mode: 'edit', id } });
  },
  closeDiscussionModal() {
    set({ discussionModal: null });
  },

  async createDiscussion(input, files = []) {
    const { repo, session } = get();
    if (!session) return false;
    if (!get().online || !navigator.onLine) {
      get().pushToast({ title: i18n.t('discuss.needOnline'), body: '', kind: 'error' });
      return false;
    }
    try {
      const id = await repo.createDiscussion(input, session.userId);
      const failed = await get().attachDiscussionFiles(id, files);
      await get().reload();
      set({ discussionModal: null, discussionId: id, discussionTab: 'open', view: 'discussions' });
      if (failed.length) get().pushToast({ title: i18n.t('errors.attachFailed', { count: failed.length }), body: failed.join('、'), kind: 'error' });
      return true;
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: discussionError(e), kind: 'error' });
      return false;
    }
  },

  async updateDiscussion(id, input, files = [], removeFiles = []) {
    if (!get().online || !navigator.onLine) {
      get().pushToast({ title: i18n.t('discuss.needOnline'), body: '', kind: 'error' });
      return false;
    }
    try {
      const { repo } = get();
      await repo.updateDiscussion(id, input);
      for (const f of removeFiles) await repo.removeDiscussionFile(f);
      if (removeFiles.length) {
        const gone = new Set(removeFiles.map((f) => f.id));
        set({ discussionFiles: get().discussionFiles.filter((f) => !gone.has(f.id)) });
      }
      const failed = await get().attachDiscussionFiles(id, files);
      set({ discussionModal: null });
      await get().reload();
      if (failed.length) get().pushToast({ title: i18n.t('errors.attachFailed', { count: failed.length }), body: failed.join('、'), kind: 'error' });
      return true;
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: discussionError(e), kind: 'error' });
      return false;
    }
  },

  async attachDiscussionFiles(discussionId, files) {
    const { repo, session } = get();
    if (!files.length || !session) return [];
    const failed: string[] = [];
    set({ uploading: true, uploadProgress: { done: 0, total: files.length } });
    try {
      for (const [i, f] of files.entries()) {
        try {
          const ready = await shrinkImage(f);
          if (ready.size > MAX_UPLOAD_MB * 1024 * 1024) throw new Error(i18n.t('errors.tooLarge', { n: MAX_UPLOAD_MB }));
          const row = await repo.addDiscussionFile(discussionId, session.userId, ready);
          set({ discussionFiles: [...get().discussionFiles, row] });
        } catch (e) {
          console.warn('discussion file failed', f.name, e);
          failed.push(f.name);
        }
        set({ uploadProgress: { done: i + 1, total: files.length } });
      }
    } finally {
      set({ uploading: false, uploadProgress: null });
    }
    return failed;
  },

  async deleteDiscussionFile(f) {
    try {
      await get().repo.removeDiscussionFile(f);
      set({ discussionFiles: get().discussionFiles.filter((x) => x.id !== f.id) });
      await get().reload();
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },

  async closeDiscussion(id, conclusion) {
    try {
      await get().repo.setDiscussionClosed(id, true, conclusion.trim());
      await get().reload();
      return true;
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
      return false;
    }
  },

  async reopenDiscussion(id) {
    try {
      await get().repo.setDiscussionClosed(id, false);
      await get().reload();
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },

  async deleteDiscussion(id) {
    try {
      await get().repo.deleteDiscussion(id);
      set({ discussionModal: null });
      // 删的是正开着的这个：和点 × 一样关掉（从日历点进来的回到日历）
      if (get().discussionId === id) get().openDiscussion(null);
      await get().reload();
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },

  async postComment(discussionId, body, files, authorName) {
    const { repo, session } = get();
    if (!session) return false;
    if (!get().online || !navigator.onLine) {
      get().pushToast({ title: i18n.t('discuss.needOnline'), body: '', kind: 'error' });
      return false;
    }
    set({ uploading: true, uploadProgress: files.length ? { done: 0, total: files.length } : null });
    try {
      // 照片先压到长边 2560px，压完再看有没有超 20 MB
      const ready: File[] = [];
      for (const f of files) ready.push(await shrinkImage(f));
      const big = ready.find((f) => f.size > MAX_UPLOAD_MB * 1024 * 1024);
      if (big) {
        get().pushToast({ title: i18n.t('errors.tooLarge', { n: MAX_UPLOAD_MB }), body: big.name, kind: 'error' });
        return false;
      }
      const res = await repo.addComment(
        { discussion_id: discussionId, author_id: session.userId, author_name: authorName, body: body.trim() },
        ready,
        (done) => set({ uploadProgress: { done, total: ready.length } }),
      );
      // 先放进本地，马上就能看到自己这条（服务器的数据随后同步过来）
      set({
        comments: [...get().comments, res.comment],
        discussionFiles: [...get().discussionFiles, ...res.files],
        discussions: get().discussions.map((d) =>
          d.id === discussionId ? { ...d, comment_count: d.comment_count + 1, last_activity_at: res.comment.created_at, last_activity_by: session.userId } : d,
        ),
      });
      get().markDiscussionRead(discussionId, res.comment.created_at);
      void get().reload();
      return true;
    } catch (e) {
      get().pushToast({ title: i18n.t('discuss.sendFailed'), body: (e as Error).message, kind: 'error' });
      return false;
    } finally {
      set({ uploading: false, uploadProgress: null });
    }
  },

  async deleteComment(c, files) {
    try {
      await get().repo.removeComment(c, files);
      set({ comments: get().comments.filter((x) => x.id !== c.id), discussionFiles: get().discussionFiles.filter((x) => x.comment_id !== c.id) });
      await get().reload();
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },

  markDiscussionRead(id, at) {
    const { session, repo } = get();
    if (!session || !at) return;
    const cur = get().discussionReads.find((r) => r.discussion_id === id && r.user_id === session.userId);
    if (cur && ts(cur.last_read_at) >= ts(at)) return;
    set({
      discussionReads: [
        ...get().discussionReads.filter((r) => !(r.discussion_id === id && r.user_id === session.userId)),
        { discussion_id: id, user_id: session.userId, last_read_at: at },
      ],
    });
    // 已读位置丢了也不要紧（下次打开再标），不打扰用户
    void repo.markDiscussionRead(id, session.userId, at).catch((e) => console.warn('mark read failed', e));
  },

  async adminUpdateProfile(id, patch) {
    try {
      await get().repo.updateProfile(id, patch);
      // 主班组改成了原来的兼任班组 → 从兼任里去掉，免得重复
      if (patch.team_id) {
        const extras = get().memberships.filter((m) => m.profile_id === id).map((m) => m.team_id);
        if (extras.includes(patch.team_id)) {
          await get().repo.setMemberships(id, extras.filter((t) => t !== patch.team_id));
        }
      }
      await get().reload();
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },
  async adminRemoveMember(id) {
    try {
      await get().repo.removeMember(id);
      await get().reload();
      return true;
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: memberError(e), kind: 'error' });
      return false;
    }
  },
  async adminRestoreMember(id) {
    try {
      await get().repo.restoreMember(id);
      await get().reload();
      return true;
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: memberError(e), kind: 'error' });
      return false;
    }
  },
  async adminSetMemberships(id, teamIds) {
    try {
      await get().repo.setMemberships(id, teamIds);
      await get().reload();
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },
  async adminUpsertTeam(team) {
    try {
      await get().repo.upsertTeam(team);
      await get().reload();
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },
  async adminDeleteTeam(id) {
    try {
      await get().repo.deleteTeam(id);
      await get().reload();
    } catch (e) {
      get().pushToast({ title: i18n.t('errors.saveFailed'), body: (e as Error).message, kind: 'error' });
    }
  },
  async setMyLang(lang) {
    get().updateSettings({ lang });
    const { me, repo } = get();
    if (me && repo.mode === 'supabase') {
      try {
        await repo.updateProfile(me.id, { lang });
      } catch {
        /* 离线时下次再同步 */
      }
    }
  },
}));

export type { Assignee, Reminder, TeamMembership };
