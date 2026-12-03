import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type {
  Assignee,
  Attachment,
  Completion,
  Discussion,
  DiscussionComment,
  DiscussionFile,
  DiscussionInput,
  DiscussionMember,
  DiscussionRead,
  Profile,
  Reminder,
  ReminderInput,
  Snooze,
  StockAlertResult,
  StockAlertRuleInput,
  StockAlertState,
  StockLevel,
  StockMark,
  StockSys,
  Stocktake,
  StocktakeImportRow,
  StocktakePhoto,
  StocktakeProgress,
  StocktakeRow,
  Submission,
  Team,
  TeamMembership,
  TidyAct,
  TidyDraft,
  TidyTask,
} from './types';
import { parseSnapshot, type StockSnapshot } from './stocktakeBuild';
import { parseBatchSnapshot, type BatchSnapshot } from './tidyExport';
import { parseRackSnapshot, type RackSnapshot } from './tidySuggest';
import { parseLevels } from './stockAlerts';
import { SKU_ORIGIN } from './warehouse';

export interface Session {
  userId: string;
  email: string;
}

export interface Snapshot {
  teams: Team[];
  profiles: Profile[];
  reminders: Reminder[];
  assignees: Assignee[];
  completions: Completion[];
  snoozes: Snooze[];
  submissions: Submission[];
  memberships: TeamMembership[]; // 兼任班组
  attachments: Attachment[]; // 创建人挂的附件
  // 讨论（0006 迁移）：留言只加载最近 DISCUSSION_WINDOW_DAYS 天的，更早的在打开讨论时按需加载
  discussions: Discussion[];
  discussionMembers: DiscussionMember[];
  comments: DiscussionComment[];
  discussionFiles: DiscussionFile[]; // 正文附件全部 + 窗口内留言的附件
  discussionReads: DiscussionRead[]; // 我的已读位置
  /** false = 数据库里还没有讨论的表（0006 迁移还没跑） */
  discussionsReady: boolean;
}

/** 私有桶：员工交的文件 / 创建人挂的附件 / 讨论里的文件 / 盘点现场照片 */
export type FileBucket = 'submissions' | 'attachments' | 'discussions' | 'stocktakes';

/** 留言只自动加载最近这么多天的 */
export const DISCUSSION_WINDOW_DAYS = 120;

/** 数据库里还没有 due_date 这一列（0007 迁移没跑）：PostgREST 报 PGRST204，直连 Postgres 是 42703 */
function missingDueColumn(e: { code?: string; message?: string } | null): boolean {
  return !!e && (e.code === 'PGRST204' || e.code === '42703') && /due_date/.test(e.message ?? '');
}

/** 设了截止日期但数据库还没升级：store 认 code，换成「请管理员先执行迁移 0007」的提示 */
export function needMigration(): Error {
  return Object.assign(new Error('column discussions.due_date is missing: run migration 0007_discussion_due_date.sql'), { code: 'DZF_NEED_0007' });
}

/** 发一条留言要登记的内容（文件本体单独传） */
export type CommentDraft = Pick<DiscussionComment, 'discussion_id' | 'author_id' | 'author_name' | 'body'>;

/** 上传回传文件时的元数据（文件本体单独传） */
export type SubmissionMeta = Omit<Submission, 'id' | 'created_at' | 'file_path' | 'file_name' | 'size' | 'mime'>;

export const MAX_UPLOAD_MB = 20;

/** Storage 对象名：时间 + 随机串 + 原扩展名（原始文件名可能有中文 / 空格，存在表里） */
function objectName(fileName: string): string {
  const ext = (fileName.match(/\.([a-z0-9]{1,8})$/i)?.[1] ?? 'bin').toLowerCase();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
}

export interface Repo {
  mode: 'supabase' | 'demo';
  getSession(): Promise<Session | null>;
  onAuthChange(cb: (s: Session | null) => void): () => void;
  signInWithEmail(email: string): Promise<void>;
  /** 输入邮件里的 6 位验证码登录（桌面端用，不需要跳转浏览器） */
  verifyEmailCode(email: string, code: string): Promise<void>;
  /** 演示模式：直接以某个示例用户身份进入 */
  signInDemo?(userId: string): Promise<void>;
  signOut(): Promise<void>;
  /** 当前登录的访问令牌（过期了会先自动刷新）；「仓库」页把它交给 SKU 网站换数据。演示模式 / 没登录 = null */
  accessToken(): Promise<string | null>;
  loadAll(): Promise<Snapshot>;
  subscribe(onChange: () => void): () => void;
  createReminder(input: ReminderInput, userId: string): Promise<string>;
  updateReminder(id: string, input: ReminderInput): Promise<void>;
  deleteReminder(id: string): Promise<void>;
  addCompletion(c: Omit<Completion, 'id' | 'completed_at'>): Promise<void>;
  removeCompletion(id: string): Promise<void>;
  setSnooze(s: Omit<Snooze, 'id'>): Promise<void>;
  clearSnooze(reminderId: string, userId: string, occurrenceAt: string): Promise<void>;
  /** 上传一个回传文件并登记；返回登记行 */
  addSubmission(meta: SubmissionMeta, file: File): Promise<Submission>;
  /** 删记录 + 删文件 */
  removeSubmission(s: Submission): Promise<void>;
  /** 拿一个短期有效的下载地址（浏览器直接打开就会下载） */
  submissionUrl(s: Submission): Promise<string>;
  /** 给提醒挂一个附件（只有创建人 / 管理员有权限，数据库里也拦着） */
  addAttachment(reminderId: string, userId: string, file: File): Promise<Attachment>;
  removeAttachment(a: Attachment): Promise<void>;
  /** 短期有效的地址：downloadName 给了就是「下载」，不给就是在浏览器里直接看（图片预览用） */
  fileUrl(bucket: FileBucket, path: string, downloadName?: string): Promise<string>;
  /** 一次拿一批图片的预览地址（缩略图用），返回 path → url */
  fileUrls(bucket: FileBucket, paths: string[]): Promise<Record<string, string>>;
  updateProfile(id: string, patch: Partial<Profile>): Promise<void>;
  /** 设置某人的兼任班组（整组替换，不含主班组） */
  setMemberships(profileId: string, teamIds: string[]): Promise<void>;
  /** 管理员移出成员（记录保留）/ 恢复；数据库里是 0012 的两个函数 */
  removeMember(id: string): Promise<void>;
  restoreMember(id: string): Promise<void>;
  upsertTeam(team: Partial<Team> & { name_zh: string; name_de: string; color: string }): Promise<void>;
  deleteTeam(id: string): Promise<void>;

  // 讨论
  createDiscussion(input: DiscussionInput, userId: string): Promise<string>;
  /** 改主题 / 内容 / 范围（只有发起人；已结束的要先重新打开） */
  updateDiscussion(id: string, input: DiscussionInput): Promise<void>;
  /** 结束（可带一句结论）/ 重新打开；只有发起人 */
  setDiscussionClosed(id: string, closed: boolean, conclusion?: string): Promise<void>;
  /** 删掉整个讨论：先清掉存储里的文件，再删行（留言、文件记录跟着删） */
  deleteDiscussion(id: string): Promise<void>;
  /** 正文附件（只有发起人） */
  addDiscussionFile(discussionId: string, userId: string, file: File): Promise<DiscussionFile>;
  removeDiscussionFile(f: DiscussionFile): Promise<void>;
  /** 发留言：文件先全部传上去，都成功了才登记留言 —— 不会留下缺附件的半条留言 */
  addComment(c: CommentDraft, files: File[], onProgress?: (done: number) => void): Promise<{ comment: DiscussionComment; files: DiscussionFile[] }>;
  /** 删留言（它的文件一起删） */
  removeComment(c: DiscussionComment, files: DiscussionFile[]): Promise<void>;
  /** 标记读到了 at（讨论的 last_activity_at，服务器时间） */
  markDiscussionRead(discussionId: string, userId: string, at: string): Promise<void>;
  /** 一个讨论的全部留言和文件（打开很早以前的讨论时用） */
  loadThread(discussionId: string): Promise<{ comments: DiscussionComment[]; files: DiscussionFile[] }>;

  // 库位空位盘点（0011 迁移）。数据量大（一个厅两三千行），不放进 loadAll，进「盘点」页才加载
  /** ready = false：数据库里还没有盘点的表（0011 迁移没跑） */
  listStocktakes(): Promise<{ ready: boolean; takes: Stocktake[]; progress: StocktakeProgress[] }>;
  loadStocktake(id: string): Promise<{ rows: StocktakeRow[]; photos: StocktakePhoto[] }>;
  /** 导入：先建盘点，再分批插行；中途失败就把这次建的整个删掉，不留半个 */
  createStocktake(
    meta: Pick<Stocktake, 'hall' | 'title' | 'exported_at'>,
    rows: StocktakeImportRow[],
    userId: string,
    onProgress?: (done: number) => void,
  ): Promise<string>;
  setStocktakeStatus(id: string, status: Stocktake['status']): Promise<void>;
  /** 删掉整次盘点（先清照片文件）；只有管理员 */
  deleteStocktake(id: string): Promise<void>;
  /** 记一行（at = 现场点的时间；比服务器上已有的更早就不改，返回服务器上的那份） */
  markStocktakeRow(rowId: number, m: StockMark, name: string, at: string): Promise<StocktakeRow>;
  addFoundRow(takeId: string, loc: string, sku: string, qty: number | null, note: string, name: string, at: string): Promise<StocktakeRow>;
  deleteFoundRow(rowId: number): Promise<void>;
  addStocktakePhoto(takeId: string, loc: string, userId: string, name: string, file: File): Promise<StocktakePhoto>;
  removeStocktakePhoto(p: StocktakePhoto): Promise<void>;
  /** 盘点三张表的实时变化（不分哪次盘点，收到的人自己筛） */
  subscribeStocktakes(onEvent: (e: StocktakeEvent) => void): () => void;
  /**
   * 「从库存数据新建」：这个厅各系统的库存 + 各系统同步时间，来自「SKU 库位查询」的 /api/stock（带当前登录令牌，
   * 那边问 Supabase 是不是已激活成员）。出错抛 StockFetchError。
   */
  stockSnapshot(hall: string): Promise<StockSnapshot>;

  // 库位整理（0014 迁移）：把占用很少的货架库位并到别的库位、搬走空托盘
  /** 没结束的任务 + 最近 TIDY_KEEP_DAYS 天结束的。ready = false：数据库里还没有这张表（0014 迁移没跑） */
  listTidy(): Promise<{ ready: boolean; tasks: TidyTask[] }>;
  /** 加任务；返回真正加进去的（来源已经在清单里、和别的任务撞了的会被跳过） */
  addTidy(drafts: TidyDraft[], name: string): Promise<TidyTask[]>;
  /** 一次现场操作（at = 现场点的时间；比服务器上已有的操作更早就不改，返回服务器上的那份） */
  actTidy(id: string, act: TidyAct, name: string, at: string): Promise<TidyTask>;
  /** 管理员：这些已搬的任务出过移库文件了 */
  markTidyExported(ids: string[]): Promise<TidyTask[]>;
  subscribeTidy(onEvent: (e: TidyEvent) => void): () => void;
  /**
   * 「生成移库文件」：这个厅各系统的批次库存（一条批次一行，带入库单号、上架时间），
   * 来自「SKU 库位查询」的 /api/stock?hall=N&batch=1。出错抛 StockFetchError。
   */
  stockBatches(hall: string): Promise<BatchSnapshot>;
  /**
   * 「整理」里扫库位看货、给合并建议：1–4 厅货架各系统的库存，每行带产品长宽高（算占用用），
   * 来自「SKU 库位查询」的 /api/stock?hall=1,2,3,4&dims=1。出错抛 StockFetchError。
   */
  stockRacks(): Promise<RackSnapshot>;

  // 库存预警（0015 迁移；0016 加了按动销「够卖不到几天」）：SKU 工具同步来的四个系统库存，按规则列出缺货 / 库存紧张的 SKU，新出现的建提醒派给班组
  /** 设置、规则、各系统处理到哪次同步、预警。ready = false：数据库里还没有这些表（0015 迁移没跑） */
  loadStockAlerts(): Promise<StockAlertState>;
  /** 上次处理过的库存合计（规则编辑里选客户 / SKU、预览「会列出几个」用） */
  loadStockLevels(): Promise<StockLevel[]>;
  /** 预警几张表有变化（别人的 app 交了数据、改了规则、选了班组） */
  subscribeStockAlerts(onChange: () => void): () => void;
  /**
   * 问「SKU 库位查询」有没有新数据（md5 = 上次处理过的；/api/stock?levels=1&v=md5），有就整份交给数据库算
   * （stock_alert_apply：判断哪个系统是新同步、比上次、建提醒都在数据库里，谁的 app 交都一样，同一次同步只算一次）。
   * 返回 null = 没有新数据。force = 管理员「照样算」的系统（这时不带 md5，一定拿整份）。
   * 取数据出错抛 StockFetchError；数据库出错抛数据库的错。
   */
  checkStockAlerts(md5: string, force?: StockSys[]): Promise<StockAlertResult | null>;
  /** 加 / 改一条规则（同一个客户 / SKU 已经有就改那条）；数据库随后重新算这个系统的预警（不建提醒） */
  saveStockAlertRule(rule: StockAlertRuleInput, name: string): Promise<void>;
  deleteStockAlertRule(id: string): Promise<void>;
  /** 管理员：预警提醒派给哪个班组；null = 只在预警页上列，不建提醒 */
  setStockAlertTeam(teamId: string | null): Promise<void>;
  /** 管理员（0016）：默认「够卖不到几天就提醒」，0 = 默认不按天数；数据库随后重新算四个系统（不建提醒） */
  setStockAlertCover(days: number): Promise<void>;
}

/** 结束了的整理任务在清单里留这么多天 */
export const TIDY_KEEP_DAYS = 14;

/** 整理任务的一条实时变化 */
export interface TidyEvent {
  type: 'INSERT' | 'UPDATE' | 'DELETE';
  row?: TidyTask;
  oldId?: string;
}

/** 取库存数据失败：auth = 登录过期 / 不是已激活成员；net = 连不上；server = 那边出错 */
export class StockFetchError extends Error {
  constructor(
    public code: 'auth' | 'net' | 'server',
    public detail = '',
  ) {
    super(`${code}${detail ? `: ${detail}` : ''}`);
  }
}

/** 盘点表的一条实时变化 */
export interface StocktakeEvent {
  table: 'stocktakes' | 'stocktake_rows' | 'stocktake_photos';
  type: 'INSERT' | 'UPDATE' | 'DELETE';
  /** INSERT / UPDATE 的新行 */
  row?: Record<string, unknown>;
  /** DELETE 只给主键 */
  oldId?: string | number;
}

/** 表还不存在（迁移没跑）：PostgREST 新版 PGRST205，旧版 / 直连 42P01 */
export function missingTable(e: { code?: string; message?: string } | null): boolean {
  return !!e && (e.code === 'PGRST205' || e.code === '42P01' || /schema cache|does not exist/i.test(e.message ?? ''));
}

/** 一次最多取多少行（Supabase 默认 Max rows = 1000） */
const PAGE = 1000;

// ---------------------------------------------------------------------------
// Supabase 实现
// ---------------------------------------------------------------------------
export function hasSupabaseConfig(): boolean {
  return !!(import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_ANON_KEY);
}

export class SupabaseRepo implements Repo {
  mode = 'supabase' as const;
  client: SupabaseClient;

  constructor() {
    this.client = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    });
  }

  async getSession(): Promise<Session | null> {
    const { data } = await this.client.auth.getSession();
    const u = data.session?.user;
    return u ? { userId: u.id, email: u.email ?? '' } : null;
  }

  onAuthChange(cb: (s: Session | null) => void): () => void {
    const { data } = this.client.auth.onAuthStateChange((_event, session) => {
      const u = session?.user;
      cb(u ? { userId: u.id, email: u.email ?? '' } : null);
    });
    return () => data.subscription.unsubscribe();
  }

  async signInWithEmail(email: string): Promise<void> {
    const { error } = await this.client.auth.signInWithOtp({
      email,
      options: { emailRedirectTo: window.location.origin },
    });
    if (error) throw error;
  }

  async verifyEmailCode(email: string, code: string): Promise<void> {
    const { error } = await this.client.auth.verifyOtp({ email, token: code.trim(), type: 'email' });
    if (error) throw error;
  }

  async signOut(): Promise<void> {
    await this.client.auth.signOut();
  }

  async accessToken(): Promise<string | null> {
    const { data } = await this.client.auth.getSession();
    return data.session?.access_token ?? null;
  }

  async loadAll(): Promise<Snapshot> {
    const since = new Date(Date.now() - 60 * 86400000).toISOString();
    const dSince = new Date(Date.now() - DISCUSSION_WINDOW_DAYS * 86400000).toISOString();
    const [teams, profiles, reminders, assignees, completions, snoozes, submissions, memberships, attachments, discussions, dMembers, comments, dFiles, dReads] = await Promise.all([
      this.client.from('teams').select('*').order('sort'),
      this.client.from('profiles').select('*').order('name'),
      this.client.from('reminders').select('*').eq('archived', false),
      this.client.from('reminder_assignees').select('*'),
      this.client.from('completions').select('*').gte('occurrence_at', since),
      this.client.from('snoozes').select('*'),
      this.client.from('submissions').select('*').gte('occurrence_at', since).order('created_at'),
      this.client.from('profile_teams').select('profile_id, team_id'),
      this.client.from('reminder_attachments').select('*').order('created_at'),
      this.client.from('discussions').select('*').order('last_activity_at', { ascending: false }),
      this.client.from('discussion_members').select('*'),
      this.client.from('discussion_comments').select('*').gte('created_at', dSince).order('created_at'),
      this.client.from('discussion_files').select('*').or(`comment_id.is.null,created_at.gte."${dSince}"`).order('created_at'),
      this.client.from('discussion_reads').select('*'),
    ]);
    const err = [teams, profiles, reminders, assignees, completions, snoozes, submissions, memberships].find((r) => r.error)?.error;
    if (err) throw err;
    return {
      teams: (teams.data ?? []) as Team[],
      profiles: (profiles.data ?? []) as Profile[],
      reminders: (reminders.data ?? []) as Reminder[],
      assignees: (assignees.data ?? []) as Assignee[],
      completions: (completions.data ?? []) as Completion[],
      snoozes: (snoozes.data ?? []) as Snooze[],
      submissions: (submissions.data ?? []) as Submission[],
      memberships: (memberships.data ?? []) as TeamMembership[],
      // 附件表是 0005 迁移加的：前端先上线、迁移还没跑时，这里报错不能把整个应用拖垮，当作没有附件
      attachments: attachments.error ? [] : ((attachments.data ?? []) as Attachment[]),
      // 讨论的表是 0006 迁移加的：同理，没跑迁移之前当作没有讨论，界面上提示先跑迁移
      discussionsReady: !discussions.error,
      // 截止日期是 0007 迁移加的：没跑之前这一列不存在，当作都没设
      discussions: discussions.error ? [] : ((discussions.data ?? []) as Discussion[]).map((d) => ({ ...d, due_date: d.due_date ?? null })),
      discussionMembers: dMembers.error ? [] : ((dMembers.data ?? []) as DiscussionMember[]),
      comments: comments.error ? [] : ((comments.data ?? []) as DiscussionComment[]),
      discussionFiles: dFiles.error ? [] : ((dFiles.data ?? []) as DiscussionFile[]),
      discussionReads: dReads.error ? [] : ((dReads.data ?? []) as DiscussionRead[]),
    };
  }

  subscribe(onChange: () => void): () => void {
    let timer: number | undefined;
    const debounced = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(onChange, 250);
    };
    const channel = this.client
      .channel('dzf-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'reminders' }, debounced)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'reminder_assignees' }, debounced)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'completions' }, debounced)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'submissions' }, debounced)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'reminder_attachments' }, debounced)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles' }, debounced)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'teams' }, debounced)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'profile_teams' }, debounced)
      .subscribe();
    // 讨论单独一个频道：一个频道里只要有一张表订阅不上（比如 0006 迁移还没跑、表还不存在），
    // 整个频道都会失败 —— 分开放，提醒的实时同步不受影响
    const discuss = this.client
      .channel('dzf-discussions')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'discussions' }, debounced)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'discussion_members' }, debounced)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'discussion_comments' }, debounced)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'discussion_files' }, debounced)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'discussion_reads' }, debounced)
      .subscribe();
    return () => {
      this.client.removeChannel(channel);
      this.client.removeChannel(discuss);
    };
  }

  private reminderRow(input: ReminderInput) {
    return {
      title: input.title,
      notes: input.notes,
      due_at: input.due_at,
      rrule: input.rrule,
      skip_holidays: input.skip_holidays,
      remind_before_min: input.remind_before_min,
      overdue_repeat_min: input.overdue_repeat_min,
      priority: input.priority,
      visibility: input.visibility,
      team_id: input.team_id,
      link: input.link,
      completion_mode: input.completion_mode,
      require_upload: input.require_upload,
    };
  }

  private async writeAssignees(reminderId: string, input: ReminderInput) {
    await this.client.from('reminder_assignees').delete().eq('reminder_id', reminderId);
    const rows = [
      ...input.assignee_user_ids.map((user_id) => ({ reminder_id: reminderId, user_id, team_id: null })),
      ...input.assignee_team_ids.map((team_id) => ({ reminder_id: reminderId, user_id: null, team_id })),
    ];
    if (rows.length) {
      const { error } = await this.client.from('reminder_assignees').insert(rows);
      if (error) throw error;
    }
  }

  async createReminder(input: ReminderInput, userId: string): Promise<string> {
    const { data, error } = await this.client
      .from('reminders')
      .insert({ ...this.reminderRow(input), created_by: userId })
      .select('id')
      .single();
    if (error) throw error;
    await this.writeAssignees(data.id as string, input);
    return data.id as string;
  }

  async updateReminder(id: string, input: ReminderInput): Promise<void> {
    const { error } = await this.client.from('reminders').update(this.reminderRow(input)).eq('id', id);
    if (error) throw error;
    await this.writeAssignees(id, input);
  }

  async deleteReminder(id: string): Promise<void> {
    const { error } = await this.client.from('reminders').update({ archived: true }).eq('id', id);
    if (error) throw error;
  }

  async addCompletion(c: Omit<Completion, 'id' | 'completed_at'>): Promise<void> {
    const { error } = await this.client.from('completions').upsert(c, { onConflict: 'reminder_id,occurrence_at,completed_by' });
    if (error) throw error;
  }

  async removeCompletion(id: string): Promise<void> {
    const { error } = await this.client.from('completions').delete().eq('id', id);
    if (error) throw error;
  }

  async setSnooze(s: Omit<Snooze, 'id'>): Promise<void> {
    const { error } = await this.client.from('snoozes').upsert(s, { onConflict: 'reminder_id,user_id,occurrence_at' });
    if (error) throw error;
  }

  async clearSnooze(reminderId: string, userId: string, occurrenceAt: string): Promise<void> {
    await this.client
      .from('snoozes')
      .delete()
      .eq('reminder_id', reminderId)
      .eq('user_id', userId)
      .eq('occurrence_at', occurrenceAt);
  }

  async addSubmission(meta: SubmissionMeta, file: File): Promise<Submission> {
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) throw new Error(`too large: ${file.name}`);
    // 对象路径只用 ASCII（原始文件名存在表里），第一段是提醒 id，Storage 权限靠它判断
    const occ = meta.occurrence_at.replace(/[^0-9]/g, '').slice(0, 12);
    const path = `${meta.reminder_id}/${occ}/${objectName(file.name)}`;
    const up = await this.client.storage.from('submissions').upload(path, file, { contentType: file.type || 'application/octet-stream', upsert: false });
    if (up.error) throw up.error;
    const row = { ...meta, file_path: path, file_name: file.name, size: file.size, mime: file.type || '' };
    const { data, error } = await this.client.from('submissions').insert(row).select('*').single();
    if (error) {
      await this.client.storage.from('submissions').remove([path]);
      throw error;
    }
    return data as Submission;
  }

  async removeSubmission(s: Submission): Promise<void> {
    const { error } = await this.client.from('submissions').delete().eq('id', s.id);
    if (error) throw error;
    await this.client.storage.from('submissions').remove([s.file_path]);
  }

  async submissionUrl(s: Submission): Promise<string> {
    return this.fileUrl('submissions', s.file_path, s.file_name);
  }

  async addAttachment(reminderId: string, userId: string, file: File): Promise<Attachment> {
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) throw new Error(`too large: ${file.name}`);
    // 对象路径只用 ASCII，第一段是提醒 id（Storage 权限靠它判断）
    const path = `${reminderId}/${objectName(file.name)}`;
    const up = await this.client.storage.from('attachments').upload(path, file, { contentType: file.type || 'application/octet-stream', upsert: false });
    if (up.error) throw up.error;
    const row = { reminder_id: reminderId, uploaded_by: userId, file_path: path, file_name: file.name, size: file.size, mime: file.type || '' };
    const { data, error } = await this.client.from('reminder_attachments').insert(row).select('*').single();
    if (error) {
      await this.client.storage.from('attachments').remove([path]);
      throw error;
    }
    return data as Attachment;
  }

  async removeAttachment(a: Attachment): Promise<void> {
    const { error } = await this.client.from('reminder_attachments').delete().eq('id', a.id);
    if (error) throw error;
    await this.client.storage.from('attachments').remove([a.file_path]);
  }

  async fileUrl(bucket: FileBucket, path: string, downloadName?: string): Promise<string> {
    const { data, error } = await this.client.storage.from(bucket).createSignedUrl(path, 600, downloadName ? { download: downloadName } : undefined);
    if (error) throw error;
    return data.signedUrl;
  }

  async fileUrls(bucket: FileBucket, paths: string[]): Promise<Record<string, string>> {
    if (!paths.length) return {};
    const { data, error } = await this.client.storage.from(bucket).createSignedUrls(paths, 3600);
    if (error) throw error;
    const out: Record<string, string> = {};
    for (const d of data ?? []) if (d.path && d.signedUrl) out[d.path] = d.signedUrl;
    return out;
  }

  async updateProfile(id: string, patch: Partial<Profile>): Promise<void> {
    const { error } = await this.client.from('profiles').update(patch).eq('id', id);
    if (error) throw error;
  }

  async removeMember(id: string): Promise<void> {
    const { error } = await this.client.rpc('admin_remove_member', { target: id });
    if (error) throw error;
  }

  async restoreMember(id: string): Promise<void> {
    const { error } = await this.client.rpc('admin_restore_member', { target: id });
    if (error) throw error;
  }

  async setMemberships(profileId: string, teamIds: string[]): Promise<void> {
    const del = await this.client.from('profile_teams').delete().eq('profile_id', profileId);
    if (del.error) throw del.error;
    if (teamIds.length) {
      const { error } = await this.client.from('profile_teams').insert(teamIds.map((team_id) => ({ profile_id: profileId, team_id })));
      if (error) throw error;
    }
  }

  async upsertTeam(team: Partial<Team> & { name_zh: string; name_de: string; color: string }): Promise<void> {
    const { error } = await this.client.from('teams').upsert(team);
    if (error) throw error;
  }

  async deleteTeam(id: string): Promise<void> {
    const { error } = await this.client.from('teams').delete().eq('id', id);
    if (error) throw error;
  }

  // -------------------------------------------------------------------------
  // 讨论
  // -------------------------------------------------------------------------
  private async writeDiscussionMembers(discussionId: string, input: DiscussionInput) {
    const del = await this.client.from('discussion_members').delete().eq('discussion_id', discussionId);
    if (del.error) throw del.error;
    if (input.visibility === 'company') return;
    const rows = [
      ...input.member_user_ids.map((user_id) => ({ discussion_id: discussionId, user_id, team_id: null })),
      ...input.member_team_ids.map((team_id) => ({ discussion_id: discussionId, user_id: null, team_id })),
    ];
    if (rows.length) {
      const { error } = await this.client.from('discussion_members').insert(rows);
      if (error) throw error;
    }
  }

  async createDiscussion(input: DiscussionInput, userId: string): Promise<string> {
    const row: Record<string, unknown> = { title: input.title, body: input.body, visibility: input.visibility, created_by: userId, created_by_name: input.created_by_name };
    const insert = (withDue: boolean) =>
      this.client
        .from('discussions')
        .insert(withDue ? { ...row, due_date: input.due_date } : row)
        .select('id')
        .single();
    let { data, error } = await insert(true);
    if (missingDueColumn(error)) {
      // 前端先上线、0007 迁移还没跑：没设截止日期就照常发起；设了就报错，不能悄悄丢掉
      if (input.due_date) throw needMigration();
      ({ data, error } = await insert(false));
    }
    if (error) throw error;
    await this.writeDiscussionMembers(data!.id as string, input);
    return data!.id as string;
  }

  async updateDiscussion(id: string, input: DiscussionInput): Promise<void> {
    const patch = { title: input.title, body: input.body, visibility: input.visibility };
    let { error } = await this.client.from('discussions').update({ ...patch, due_date: input.due_date }).eq('id', id);
    if (missingDueColumn(error)) {
      if (input.due_date) throw needMigration();
      ({ error } = await this.client.from('discussions').update(patch).eq('id', id));
    }
    if (error) throw error;
    await this.writeDiscussionMembers(id, input);
  }

  async setDiscussionClosed(id: string, closed: boolean, conclusion?: string): Promise<void> {
    // 结束时间由数据库换成服务器时间；只有发起人改得动（RLS），别人改会是 0 行 → 当作失败
    const patch = closed ? { closed_at: new Date().toISOString(), conclusion: conclusion ?? '' } : { closed_at: null };
    const { data, error } = await this.client.from('discussions').update(patch).eq('id', id).select('id');
    if (error) throw error;
    if (!data?.length) throw new Error('only the creator can close / reopen this discussion');
  }

  async deleteDiscussion(id: string): Promise<void> {
    // 存储里的对象要趁讨论还在时删（删除权限要查「是不是这个讨论的发起人」）
    const { data, error } = await this.client.from('discussion_files').select('file_path').eq('discussion_id', id);
    if (error) throw error;
    const paths = (data ?? []).map((r) => r.file_path as string);
    for (let i = 0; i < paths.length; i += 100) await this.client.storage.from('discussions').remove(paths.slice(i, i + 100));
    const del = await this.client.from('discussions').delete().eq('id', id).select('id');
    if (del.error) throw del.error;
    if (!del.data?.length) throw new Error('not allowed');
  }

  private async uploadDiscussionObject(discussionId: string, file: File): Promise<string> {
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) throw new Error(`too large: ${file.name}`);
    // 对象路径只用 ASCII，第一段是讨论 id（Storage 权限靠它判断）
    const path = `${discussionId}/${objectName(file.name)}`;
    const up = await this.client.storage.from('discussions').upload(path, file, { contentType: file.type || 'application/octet-stream', upsert: false });
    if (up.error) throw up.error;
    return path;
  }

  async addDiscussionFile(discussionId: string, userId: string, file: File): Promise<DiscussionFile> {
    const path = await this.uploadDiscussionObject(discussionId, file);
    const row = { discussion_id: discussionId, comment_id: null, uploaded_by: userId, file_path: path, file_name: file.name, size: file.size, mime: file.type || '' };
    const { data, error } = await this.client.from('discussion_files').insert(row).select('*').single();
    if (error) {
      await this.client.storage.from('discussions').remove([path]);
      throw error;
    }
    return data as DiscussionFile;
  }

  async removeDiscussionFile(f: DiscussionFile): Promise<void> {
    const { data, error } = await this.client.from('discussion_files').delete().eq('id', f.id).select('id');
    if (error) throw error;
    if (!data?.length) throw new Error('not allowed');
    await this.client.storage.from('discussions').remove([f.file_path]);
  }

  async addComment(c: CommentDraft, files: File[], onProgress?: (done: number) => void): Promise<{ comment: DiscussionComment; files: DiscussionFile[] }> {
    const uploaded: { path: string; file: File }[] = [];
    try {
      for (const f of files) {
        uploaded.push({ path: await this.uploadDiscussionObject(c.discussion_id, f), file: f });
        onProgress?.(uploaded.length);
      }
      const { data, error } = await this.client.from('discussion_comments').insert(c).select('*').single();
      if (error) throw error;
      const comment = data as DiscussionComment;
      if (!uploaded.length) return { comment, files: [] };
      const rows = uploaded.map((u) => ({
        discussion_id: c.discussion_id,
        comment_id: comment.id,
        uploaded_by: c.author_id,
        file_path: u.path,
        file_name: u.file.name,
        size: u.file.size,
        mime: u.file.type || '',
      }));
      const ins = await this.client.from('discussion_files').insert(rows).select('*');
      if (ins.error) {
        await this.client.from('discussion_comments').delete().eq('id', comment.id);
        throw ins.error;
      }
      return { comment, files: (ins.data ?? []) as DiscussionFile[] };
    } catch (e) {
      if (uploaded.length) await this.client.storage.from('discussions').remove(uploaded.map((u) => u.path));
      throw e;
    }
  }

  async removeComment(c: DiscussionComment, files: DiscussionFile[]): Promise<void> {
    // 先删行（没权限就停在这里），再删存储对象（上传人 / 管理员都删得动）
    const { data, error } = await this.client.from('discussion_comments').delete().eq('id', c.id).select('id');
    if (error) throw error;
    if (!data?.length) throw new Error('not allowed');
    if (files.length) await this.client.storage.from('discussions').remove(files.map((f) => f.file_path));
  }

  async markDiscussionRead(discussionId: string, userId: string, at: string): Promise<void> {
    const { error } = await this.client
      .from('discussion_reads')
      .upsert({ discussion_id: discussionId, user_id: userId, last_read_at: at }, { onConflict: 'discussion_id,user_id' });
    if (error) throw error;
  }

  async loadThread(discussionId: string): Promise<{ comments: DiscussionComment[]; files: DiscussionFile[] }> {
    const [c, f] = await Promise.all([
      this.client.from('discussion_comments').select('*').eq('discussion_id', discussionId).order('created_at'),
      this.client.from('discussion_files').select('*').eq('discussion_id', discussionId).order('created_at'),
    ]);
    if (c.error) throw c.error;
    if (f.error) throw f.error;
    return { comments: (c.data ?? []) as DiscussionComment[], files: (f.data ?? []) as DiscussionFile[] };
  }

  // ---------------------------------------------------------------------------
  // 库位空位盘点
  // ---------------------------------------------------------------------------
  async listStocktakes(): Promise<{ ready: boolean; takes: Stocktake[]; progress: StocktakeProgress[] }> {
    const [t, p] = await Promise.all([
      this.client.from('stocktakes').select('*').order('created_at', { ascending: false }),
      this.client.from('stocktake_progress').select('*'),
    ]);
    if (t.error) {
      if (missingTable(t.error)) return { ready: false, takes: [], progress: [] };
      throw t.error;
    }
    return { ready: true, takes: (t.data ?? []) as Stocktake[], progress: p.error ? [] : ((p.data ?? []) as StocktakeProgress[]) };
  }

  async loadStocktake(id: string): Promise<{ rows: StocktakeRow[]; photos: StocktakePhoto[] }> {
    const rows: StocktakeRow[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await this.client
        .from('stocktake_rows')
        .select('*')
        .eq('stocktake_id', id)
        .order('seq')
        .order('id')
        .range(from, from + PAGE - 1);
      if (error) throw error;
      rows.push(...((data ?? []) as StocktakeRow[]));
      if (!data || data.length < PAGE) break;
    }
    const { data: photos, error } = await this.client.from('stocktake_photos').select('*').eq('stocktake_id', id).order('created_at');
    if (error) throw error;
    return { rows, photos: (photos ?? []) as StocktakePhoto[] };
  }

  async createStocktake(
    meta: Pick<Stocktake, 'hall' | 'title' | 'exported_at'>,
    rows: StocktakeImportRow[],
    userId: string,
    onProgress?: (done: number) => void,
  ): Promise<string> {
    const { data, error } = await this.client.from('stocktakes').insert({ ...meta, created_by: userId }).select('id').single();
    if (error) throw error;
    const id = data.id as string;
    try {
      for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500).map((r) => ({ ...r, stocktake_id: id }));
        const { error: e } = await this.client.from('stocktake_rows').insert(chunk);
        if (e) throw e;
        onProgress?.(Math.min(rows.length, i + 500));
      }
    } catch (e) {
      await this.client.from('stocktakes').delete().eq('id', id);
      throw e;
    }
    return id;
  }

  async setStocktakeStatus(id: string, status: Stocktake['status']): Promise<void> {
    const { data, error } = await this.client
      .from('stocktakes')
      .update({ status, closed_at: status === 'closed' ? new Date().toISOString() : null })
      .eq('id', id)
      .select('id');
    if (error) throw error;
    if (!data?.length) throw new Error('not allowed');
  }

  async deleteStocktake(id: string): Promise<void> {
    const { data: photos, error: pe } = await this.client.from('stocktake_photos').select('file_path').eq('stocktake_id', id);
    if (pe) throw pe;
    const paths = (photos ?? []).map((p) => p.file_path as string);
    for (let i = 0; i < paths.length; i += 100) await this.client.storage.from('stocktakes').remove(paths.slice(i, i + 100));
    const { data, error } = await this.client.from('stocktakes').delete().eq('id', id).select('id');
    if (error) throw error;
    if (!data?.length) throw new Error('not allowed');
  }

  async markStocktakeRow(rowId: number, m: StockMark, name: string, at: string): Promise<StocktakeRow> {
    const { data, error } = await this.client.rpc('stocktake_mark', {
      p_row: rowId,
      p_status: m.status,
      p_can_add: m.can_add,
      p_actual: m.actual,
      p_note: m.note,
      p_name: name,
      p_at: at,
    });
    if (error) throw error;
    return data as StocktakeRow;
  }

  async addFoundRow(takeId: string, loc: string, sku: string, qty: number | null, note: string, name: string, at: string): Promise<StocktakeRow> {
    const { data, error } = await this.client.rpc('stocktake_add_found', {
      p_take: takeId,
      p_loc: loc,
      p_sku: sku,
      p_qty: qty,
      p_note: note,
      p_name: name,
      p_at: at,
    });
    if (error) throw error;
    return data as StocktakeRow;
  }

  async deleteFoundRow(rowId: number): Promise<void> {
    const { error } = await this.client.rpc('stocktake_delete_found', { p_row: rowId });
    if (error) throw error;
  }

  async addStocktakePhoto(takeId: string, loc: string, userId: string, name: string, file: File): Promise<StocktakePhoto> {
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) throw new Error(`too large: ${file.name}`);
    const path = `${takeId}/${objectName(file.name)}`;
    const up = await this.client.storage.from('stocktakes').upload(path, file, { contentType: file.type || 'application/octet-stream', upsert: false });
    if (up.error) throw up.error;
    const row = { stocktake_id: takeId, loc, file_path: path, file_name: file.name, size: file.size, mime: file.type || '', uploaded_by: userId, uploaded_by_name: name };
    const { data, error } = await this.client.from('stocktake_photos').insert(row).select('*').single();
    if (error) {
      await this.client.storage.from('stocktakes').remove([path]);
      throw error;
    }
    return data as StocktakePhoto;
  }

  async removeStocktakePhoto(p: StocktakePhoto): Promise<void> {
    // 先删文件（权限靠登记行判断，行还在才删得动），再删登记行
    await this.client.storage.from('stocktakes').remove([p.file_path]);
    const { data, error } = await this.client.from('stocktake_photos').delete().eq('id', p.id).select('id');
    if (error) throw error;
    if (!data?.length) throw new Error('not allowed');
  }

  /** 向「SKU 库位查询」要库存（带当前登录令牌，那边问 Supabase 是不是已激活成员）；回来的 JSON 原样给调用的人去解析 */
  private async stockJson(query: string): Promise<unknown> {
    const token = await this.accessToken();
    if (!token) throw new StockFetchError('auth');
    let r: Response;
    try {
      r = await fetch(`${SKU_ORIGIN}/api/stock?${query}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
    } catch (e) {
      throw new StockFetchError('net', String((e as Error)?.message ?? e));
    }
    let j: unknown = null;
    try {
      j = await r.json();
    } catch {
      /* 不是 JSON */
    }
    const err = (j as { error?: string; msg?: string } | null) ?? {};
    if (r.status === 401 || err.error === 'APP_AUTH') throw new StockFetchError('auth');
    if (!r.ok) throw new StockFetchError('server', err.msg || err.error || `HTTP ${r.status}`);
    return j;
  }

  async stockSnapshot(hall: string): Promise<StockSnapshot> {
    const j = await this.stockJson(`hall=${encodeURIComponent(hall)}`);
    try {
      return parseSnapshot(j, hall);
    } catch (e) {
      throw new StockFetchError('server', String((e as Error)?.message ?? e));
    }
  }

  subscribeStocktakes(onEvent: (e: StocktakeEvent) => void): () => void {
    const handler = (table: StocktakeEvent['table']) => (payload: { eventType: string; new: Record<string, unknown>; old: Record<string, unknown> }) => {
      const type = payload.eventType as StocktakeEvent['type'];
      onEvent(type === 'DELETE' ? { table, type, oldId: payload.old?.id as string | number } : { table, type, row: payload.new });
    };
    // 单独一个频道：表还不存在（迁移没跑）时只是这个频道订阅失败，不影响提醒和讨论
    const channel = this.client
      .channel('dzf-stocktakes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stocktakes' }, handler('stocktakes'))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stocktake_rows' }, handler('stocktake_rows'))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stocktake_photos' }, handler('stocktake_photos'))
      .subscribe();
    return () => {
      void this.client.removeChannel(channel);
    };
  }

  // ---------------------------------------------------------------------------
  // 库位整理
  // ---------------------------------------------------------------------------
  async listTidy(): Promise<{ ready: boolean; tasks: TidyTask[] }> {
    const since = new Date(Date.now() - TIDY_KEEP_DAYS * 86400000).toISOString();
    const tasks: TidyTask[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await this.client
        .from('tidy_tasks')
        .select('*')
        .or(`status.in.(todo,moved,problem),closed_at.gte.${since}`)
        .order('created_at')
        .order('id')
        .range(from, from + PAGE - 1);
      if (error) {
        if (missingTable(error)) return { ready: false, tasks: [] };
        throw error;
      }
      tasks.push(...((data ?? []) as TidyTask[]));
      if ((data ?? []).length < PAGE) break;
    }
    return { ready: true, tasks };
  }

  async addTidy(drafts: TidyDraft[], name: string): Promise<TidyTask[]> {
    const { data, error } = await this.client.rpc('tidy_add', { p_tasks: drafts, p_name: name });
    if (error) throw error;
    return (data ?? []) as TidyTask[];
  }

  async actTidy(id: string, act: TidyAct, name: string, at: string): Promise<TidyTask> {
    const { data, error } = await this.client.rpc('tidy_act', {
      p_id: id,
      p_action: act.action,
      p_dst: 'dst' in act ? (act.dst ?? null) : null,
      p_problem: act.action === 'problem' ? act.problem : null,
      p_note: 'note' in act ? (act.note ?? null) : null,
      p_name: name,
      p_at: at,
    });
    if (error) throw error;
    return data as TidyTask;
  }

  async markTidyExported(ids: string[]): Promise<TidyTask[]> {
    const { data, error } = await this.client.rpc('tidy_exported', { p_ids: ids });
    if (error) throw error;
    return (data ?? []) as TidyTask[];
  }

  subscribeTidy(onEvent: (e: TidyEvent) => void): () => void {
    // 单独一个频道：表还不存在（迁移没跑）时只是这个频道订阅失败，不影响别的
    const channel = this.client
      .channel('dzf-tidy')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tidy_tasks' }, (payload: { eventType: string; new: Record<string, unknown>; old: Record<string, unknown> }) => {
        const type = payload.eventType as TidyEvent['type'];
        onEvent(type === 'DELETE' ? { type, oldId: payload.old?.id as string } : { type, row: payload.new as unknown as TidyTask });
      })
      .subscribe();
    return () => {
      void this.client.removeChannel(channel);
    };
  }

  async stockBatches(hall: string): Promise<BatchSnapshot> {
    const j = await this.stockJson(`hall=${encodeURIComponent(hall)}&batch=1`);
    try {
      return parseBatchSnapshot(j, hall);
    } catch (e) {
      throw new StockFetchError('server', String((e as Error)?.message ?? e));
    }
  }

  async stockRacks(): Promise<RackSnapshot> {
    const j = await this.stockJson('hall=1,2,3,4&dims=1');
    try {
      return parseRackSnapshot(j);
    } catch (e) {
      throw new StockFetchError('server', String((e as Error)?.message ?? e));
    }
  }

  // ---------------------------------------------------------------------------
  // 库存预警
  // ---------------------------------------------------------------------------
  async loadStockAlerts(): Promise<StockAlertState> {
    const [cfg, rules, sys] = await Promise.all([
      this.client.from('stock_alert_config').select('*').eq('id', 1).maybeSingle(),
      this.client.from('stock_alert_rules').select('*').order('sys').order('cust').order('sku'),
      this.client.from('stock_alert_sys').select('*'),
    ]);
    for (const r of [cfg, rules, sys]) {
      if (r.error) {
        if (missingTable(r.error)) return { ready: false, config: null, rules: [], sys: [], alerts: [] };
        throw r.error;
      }
    }
    const alerts: StockAlertState['alerts'] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await this.client.from('stock_alerts').select('*').order('sys').order('sku').range(from, from + PAGE - 1);
      if (error) throw error;
      alerts.push(...((data ?? []) as StockAlertState['alerts']));
      if ((data ?? []).length < PAGE) break;
    }
    return {
      ready: true,
      config: (cfg.data as StockAlertState['config']) ?? null,
      rules: (rules.data ?? []) as StockAlertState['rules'],
      sys: (sys.data ?? []) as StockAlertState['sys'],
      alerts,
    };
  }

  async loadStockLevels(): Promise<StockLevel[]> {
    const out: StockLevel[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await this.client.from('stock_levels').select('*').order('sys').order('sku').range(from, from + PAGE - 1);
      if (error) {
        if (missingTable(error)) return [];
        throw error;
      }
      out.push(...((data ?? []) as StockLevel[]));
      if ((data ?? []).length < PAGE) break;
    }
    return out;
  }

  subscribeStockAlerts(onChange: () => void): () => void {
    // 单独一个频道：表还不存在（迁移没跑）时只是这个频道订阅失败，不影响别的
    let ch = this.client.channel('dzf-stock-alerts');
    for (const table of ['stock_alerts', 'stock_alert_rules', 'stock_alert_sys', 'stock_alert_config']) {
      ch = ch.on('postgres_changes', { event: '*', schema: 'public', table }, () => onChange());
    }
    const channel = ch.subscribe();
    return () => {
      void this.client.removeChannel(channel);
    };
  }

  async checkStockAlerts(md5: string, force: StockSys[] = []): Promise<StockAlertResult | null> {
    const ask = force.length || !/^[0-9a-f]{32}$/.test(md5) ? 'levels=1' : `levels=1&v=${md5}`;
    const j = await this.stockJson(ask);
    let feed: ReturnType<typeof parseLevels>;
    try {
      feed = parseLevels(j);
    } catch (e) {
      throw new StockFetchError('server', String((e as Error)?.message ?? e));
    }
    if (feed.same) return null;
    const { data, error } = await this.client.rpc('stock_alert_apply', {
      p_md5: feed.md5,
      p_sync: feed.sync,
      p_levels: feed.levels,
      p_force: force.length ? force : null,
    });
    if (error) throw error;
    return data as StockAlertResult;
  }

  async saveStockAlertRule(rule: StockAlertRuleInput, name: string): Promise<void> {
    const args = {
      p_sys: rule.sys,
      p_cust: rule.cust,
      p_sku: rule.sku,
      p_min: rule.min_qty,
      p_zero: rule.zero,
      p_name: name || null,
    };
    // p_cover（0016）：-1 = 跟默认，0 = 不按天数，1–365 = 天数
    const { error } = await this.client.rpc('stock_alert_rule_save', { ...args, p_cover: rule.cover_days ?? -1 });
    if (!error) return;
    // 数据库还没跑 0016（没有带 p_cover 的函数）：天数存不了，件数 / 变成 0 照样存
    if (error.code === 'PGRST202' && rule.cover_days == null) {
      const r = await this.client.rpc('stock_alert_rule_save', args);
      if (r.error) throw r.error;
      return;
    }
    throw error;
  }

  async deleteStockAlertRule(id: string): Promise<void> {
    const { error } = await this.client.rpc('stock_alert_rule_delete', { p_id: id });
    if (error) throw error;
  }

  async setStockAlertTeam(teamId: string | null): Promise<void> {
    const { error } = await this.client.rpc('stock_alert_set_team', { p_team: teamId });
    if (error) throw error;
  }

  async setStockAlertCover(days: number): Promise<void> {
    const { error } = await this.client.rpc('stock_alert_set_cover', { p_days: days });
    if (error) throw error;
  }
}
