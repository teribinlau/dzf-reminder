export type Role = 'admin' | 'member';
export type Lang = 'zh-CN' | 'de-DE';
export type Priority = 'low' | 'medium' | 'high';
export type Visibility = 'private' | 'team' | 'company';
export type CompletionMode = 'any' | 'each';

export interface Team {
  id: string;
  name_zh: string;
  name_de: string;
  color: string;
  sort: number;
}

export interface Profile {
  id: string;
  email: string;
  name: string;
  team_id: string | null;
  role: Role;
  lang: Lang;
  is_station: boolean;
  active: boolean;
  /** 被管理员「移出」的时间（0012 迁移加的）：空 = 正常成员；有值 = 不在名单里、登录后什么都看不到，记录保留 */
  deleted_at?: string | null;
}

export interface Reminder {
  id: string;
  title: string;
  notes: string;
  due_at: string; // ISO (UTC)
  tz: string;
  rrule: string | null;
  skip_holidays: boolean;
  remind_before_min: number;
  overdue_repeat_min: number;
  priority: Priority;
  visibility: Visibility;
  team_id: string | null;
  created_by: string;
  link: string; // 关联链接：可以多行，每行一个，可写「名称 链接」（见 links.ts）
  completion_mode: CompletionMode;
  require_upload: boolean; // 需要回传文件：必须上传文件才能点完成
  archived: boolean;
  source: string | null; // 外部来源：'notion' = Notion 到柜登记表；null = 手动创建
  source_key: string | null;
  /** 德语版标题 / 备注（0010 迁移加的）：只有 Notion 同步会填；德语界面有就显示它，没有还是显示 title / notes */
  title_de?: string | null;
  notes_de?: string | null;
  created_at: string;
  updated_at: string;
}

/** 兼任班组：主班组之外，这个人还属于哪些班组 */
export interface TeamMembership {
  profile_id: string;
  team_id: string;
}

export interface Assignee {
  id: string;
  reminder_id: string;
  user_id: string | null;
  team_id: string | null;
}

export interface Completion {
  id: string;
  reminder_id: string;
  occurrence_at: string;
  completed_by: string;
  completed_by_name: string;
  completed_at: string;
  note: string;
}

/** 回传文件：员工上传的填好的表格 / 照片，文件本体在 Storage 桶 submissions */
export interface Submission {
  id: string;
  reminder_id: string;
  occurrence_at: string;
  uploaded_by: string;
  uploaded_by_name: string; // 工位模式下选的名字
  file_path: string;
  file_name: string;
  size: number;
  mime: string;
  created_at: string;
}

/** 创建人挂在提醒上的附件（照片、PDF、表格……）；和员工完成时交的 Submission 分开 */
export interface Attachment {
  id: string;
  reminder_id: string;
  uploaded_by: string;
  file_path: string; // Storage 桶 attachments 里的对象路径：<reminder_id>/<随机名>.<ext>
  file_name: string; // 原始文件名（可以含中文）
  size: number;
  mime: string;
  created_at: string;
}

/** 讨论：company = 全公司；members = 只有 discussion_members 里的人和班组（兼任也算），外加发起人和管理员 */
export type DiscussionVisibility = 'members' | 'company';

export interface Discussion {
  id: string;
  title: string;
  body: string;
  created_by: string;
  created_by_name: string; // 工位账号发起时选的名字
  visibility: DiscussionVisibility;
  closed_at: string | null; // 不为空 = 已结束（只读），只有发起人能结束 / 重新打开
  conclusion: string; // 结束时写的一句结论
  comment_count: number; // 服务器维护；比本地加载到的多 = 有更早的留言没加载
  last_activity_at: string; // 最近一次动静（新留言 / 改内容 / 结束 / 重开）的服务器时间
  last_activity_by: string | null;
  /** 截止日期（柏林本地日期 YYYY-MM-DD），可以不设；设了就出现在日历的那一天（不弹提醒）。0007 迁移加的 */
  due_date: string | null;
  created_at: string;
  updated_at: string;
}

export interface DiscussionMember {
  id: string;
  discussion_id: string;
  user_id: string | null;
  team_id: string | null;
}

export interface DiscussionComment {
  id: string;
  discussion_id: string;
  author_id: string;
  author_name: string; // 工位账号留言时选的名字
  body: string;
  created_at: string;
}

/** 讨论里的文件：comment_id 为空 = 正文附件，否则是那条留言的附件；文件本体在 Storage 桶 discussions */
export interface DiscussionFile {
  id: string;
  discussion_id: string;
  comment_id: string | null;
  uploaded_by: string;
  file_path: string;
  file_name: string;
  size: number;
  mime: string;
  created_at: string;
}

/** 我在某个讨论里读到了哪一刻（存的是讨论的 last_activity_at，服务器时间） */
export interface DiscussionRead {
  discussion_id: string;
  user_id: string;
  last_read_at: string;
}

export interface DiscussionInput {
  title: string;
  body: string;
  visibility: DiscussionVisibility;
  member_user_ids: string[];
  member_team_ids: string[];
  created_by_name: string;
  due_date: string | null;
}

export interface Snooze {
  id: string;
  reminder_id: string;
  user_id: string;
  occurrence_at: string;
  until: string;
}

/** 一次具体的到期（重复提醒展开后的一项） */
export interface Occurrence {
  key: string; // reminderId|occurrenceISO
  reminder: Reminder;
  at: Date; // 到期时间
  completion: Completion | null; // any 模式：第一条完成记录；each 模式：当前用户的完成记录
  completions: Completion[];
  submissions: Submission[]; // 这一次到期的回传文件
  snoozedUntil: Date | null;
  isOverdue: boolean;
  /** 重复提醒里超过 48 小时仍未完成的旧日期：不再当作逾期催办，只在历史里记为「未完成」 */
  stale: boolean;
}

export interface ReminderInput {
  title: string;
  notes: string;
  due_at: string;
  rrule: string | null;
  skip_holidays: boolean;
  remind_before_min: number;
  overdue_repeat_min: number;
  priority: Priority;
  visibility: Visibility;
  team_id: string | null;
  link: string;
  completion_mode: CompletionMode;
  require_upload: boolean;
  assignee_user_ids: string[];
  assignee_team_ids: string[];
}

/** 皮肤（每台设备各自选，存在本机设置里），定义在 src/skins.css + src/lib/skins.ts */
export type Skin = 'default' | 'opencode' | 'notion' | 'popcart' | 'glass';

export interface Settings {
  lang: Lang;
  skin: Skin;
  autostart: boolean;
  closeToTray: boolean;
  systemNotifications: boolean;
  sound: boolean;
  alertWindow: boolean; // 高优先级额外弹置顶小窗
  defaultRemindBefore: number;
  dndEnabled: boolean;
  dndFrom: string; // "18:30"
  dndTo: string; // "07:00"
  dndWeekend: boolean;
  overdueRepeatMin: number;
}

export const DEFAULT_SETTINGS: Settings = {
  lang: 'zh-CN',
  skin: 'default',
  autostart: true,
  closeToTray: true,
  systemNotifications: true,
  sound: true,
  alertWindow: true,
  defaultRemindBefore: 15,
  dndEnabled: true,
  dndFrom: '18:30',
  dndTo: '07:00',
  dndWeekend: true,
  overdueRepeatMin: 30,
};

export const TZ = 'Europe/Berlin';

// ---------------------------------------------------------------------------
// 库位空位盘点（0011 迁移）：「仓库」→「盘点」
// ---------------------------------------------------------------------------

/** 现场状态：空 / 半 / 满 / 异（只记在每个库位的第一行） */
/** 空 / 半 / 满 / 无（这个号现在没有能用的位置）/ 异 */
export type StockStatus = 'empty' | 'half' | 'full' | 'none' | 'odd';

/** 一次盘点（一个厅，导入一张盘点表） */
export interface Stocktake {
  id: string;
  hall: string;
  title: string;
  exported_at: string | null; // WMS 导出时间
  status: 'open' | 'closed';
  created_by: string | null;
  created_at: string;
  closed_at: string | null;
}

/** 列表上的进度：多少个库位、盘了多少个 */
export interface StocktakeProgress {
  stocktake_id: string;
  locations: number;
  counted: number;
}

/** 盘点表的一行 = 库位 + 系统 + SKU；空库位一行；现场加的「表上没有的货」added = true */
export interface StocktakeRow {
  id: number;
  stocktake_id: string;
  seq: number;
  serial: string; // 4-001；现场加的 4-001+1
  aisle: string; // 通道 '01' / '02-03'
  pos: number | null;
  loc: string; // 统一库位号 B4-13-44-03
  codes: string[]; // 扫码认得的库位码
  is_first: boolean; // 本库位第一行：状态 / 还能放只记在这一行
  sku: string;
  wms: string; // 盘古 / DECGN / DZF
  customer: string;
  lo: number; // 应有下限 = 在库 − 待出
  hi: number; // 应有上限 = 在库
  tag: string;
  extra: boolean; // 库容表外的库位号
  info: Record<string, unknown>;
  added: boolean;
  added_by: string | null;
  status: StockStatus | null;
  can_add: number | null; // 还能放（件），只在「半」时
  actual: number | null; // 实数：现场数超出范围时才填
  note: string;
  counted_by: string | null;
  counted_by_name: string;
  counted_at: string | null;
}

/** 现场记下的一行 */
export interface StockMark {
  status: StockStatus | null;
  can_add: number | null;
  actual: number | null;
  note: string;
}

/** 导入时的一行（还没有 id、没有现场记录） */
export type StocktakeImportRow = Pick<
  StocktakeRow,
  'seq' | 'serial' | 'aisle' | 'pos' | 'loc' | 'codes' | 'is_first' | 'sku' | 'wms' | 'customer' | 'lo' | 'hi' | 'tag' | 'extra' | 'info'
>;

/** 现场照片（一个库位可以有几张），文件在私有桶 stocktakes */
export interface StocktakePhoto {
  id: string;
  stocktake_id: string;
  loc: string;
  file_path: string;
  file_name: string;
  size: number;
  mime: string;
  uploaded_by: string;
  uploaded_by_name: string;
  created_at: string;
}

// ---------------------------------------------------------------------------
// 库位整理（0014 迁移）：把占用很少的货架库位并到别的库位、搬走空托盘
// ---------------------------------------------------------------------------
/** move = 整个库位并到另一个库位；pallet = 搬走空托盘 */
export type TidyKind = 'move' | 'pallet';
/** todo 待搬 → moved 已搬（等出移库文件 / 导入）→ done 完成；problem 有问题（停下）；cancelled 不搬了 */
export type TidyStatus = 'todo' | 'moved' | 'problem' | 'done' | 'cancelled';
/** 搬不了的原因：数量不对 / 货不在 / 目标放不下 / 别的 */
export type TidyProblem = '' | 'qty' | 'missing' | 'full' | 'other';

export interface TidyTask {
  id: string;
  kind: TidyKind;
  /** 来源库位，统一写法 B2-14-34-01 */
  src: string;
  /** 目标库位（空托盘任务为空） */
  dst: string;
  hall: string;
  /** 货在哪个系统：B3 / DECGN / HP / DZF */
  sys: string;
  customer: string;
  /** 加入时来源的占用（0–1） */
  fill: number | null;
  dst_before: number | null;
  dst_after: number | null;
  same_sku: boolean;
  /** 加入时系统里的货：[SKU, 件数] */
  lines: [string, number][];
  status: TidyStatus;
  problem: TidyProblem;
  note: string;
  /** 实际放到的库位（现场换了目标时和 dst 不一样） */
  moved_to: string;
  created_by: string | null;
  created_by_name: string;
  created_at: string;
  acted_by: string | null;
  acted_by_name: string;
  acted_at: string | null;
  exported_at: string | null;
  exported_by: string | null;
  closed_at: string | null;
}

/** 要加进清单的一条（3D 页「加入整理」发来的，或者手机上报的空托盘）。id 在本机先生成，离线也能接着操作 */
export interface TidyDraft {
  id: string;
  kind: TidyKind;
  src: string;
  dst: string;
  sys: string;
  cust: string;
  fill: number | null;
  before: number | null;
  after: number | null;
  same: boolean;
  lines: [string, number][];
  note: string;
}

/** 一次现场操作（和数据库函数 tidy_act 的 p_action 对应） */
export type TidyAct =
  | { action: 'moved'; dst?: string; note?: string }
  | { action: 'problem'; problem: Exclude<TidyProblem, ''>; note: string }
  | { action: 'reopen' }
  | { action: 'done' }
  | { action: 'cancel' }
  | { action: 'retarget'; dst: string };

// ---------------------------------------------------------------------------
// 库存预警（0015 迁移）：SKU 工具同步来的四个系统库存，按规则列出缺货 / 库存紧张（低于下限、0016 起还有够卖不到几天）的 SKU
// ---------------------------------------------------------------------------
export type StockSys = 'B3' | 'DECGN' | 'HP' | 'DZF';
export const STOCK_SYS: StockSys[] = ['B3', 'DECGN', 'HP', 'DZF'];

export interface StockAlertConfig {
  /** 预警提醒派给哪个班组；null = 只在预警页上列，不建提醒 */
  team_id: string | null;
  /** 最近一次处理过的 SKU 工具数据（md5） */
  md5: string;
  /** 默认「够卖不到几天」就预警（0016 迁移；0 = 都不按天数）。没跑 0016 时没有这一列 */
  cover_default?: number;
  updated_by: string | null;
  updated_at: string;
}

/** 规则：sku 空 = 这个客户的所有 SKU；sku 不空 = 单独设的这个 SKU（整条优先于客户的） */
export interface StockAlertRule {
  id: string;
  sys: StockSys;
  cust: string;
  sku: string;
  /** 可用 < N 预警；null = 不按件数 */
  min_qty: number | null;
  /** 从有货变成 0 预警 */
  zero: boolean;
  /** 够卖不到几天预警：null = 跟默认，0 = 不按天数（0016 迁移） */
  cover_days?: number | null;
  updated_by: string | null;
  updated_by_name: string;
  updated_at: string;
}

/** 各系统处理到哪次同步了；held_* = 看着不对（一下子很多 SKU 变成 0）、先没算的那次 */
export interface StockAlertSys {
  sys: StockSys;
  sync_at: string | null;
  sync_dt: string;
  skus: number;
  checked_at: string | null;
  held_at: string | null;
  held_dt: string;
  held_drop: number | null;
  held_total: number | null;
  /** 处理的那次同步带没带动销（0016 迁移） */
  rated?: boolean | null;
}

export type StockAlertKind = 'zero' | 'low';

export interface StockAlert {
  sys: StockSys;
  sku: string;
  cust: string;
  kind: StockAlertKind;
  avail: number;
  onhand: number;
  out_qty: number;
  /** 暂存 + 不良品的在库（不算可用，只做提示） */
  other: number;
  min_qty: number | null;
  /** 出预警前的可用；第一次当底数 / 改规则算出来的没有 */
  prev_avail: number | null;
  /** 系统里已经没有这个 SKU 的库存了 */
  gone: boolean;
  /** 最近 7 / 30 天出库（0016 迁移；没有动销数据 = null） */
  q7?: number | null;
  q30?: number | null;
  /** 够卖几天（一位小数；没出库 / 不知道 = null） */
  cover_left?: number | string | null;
  /** 这条预警按的「够卖不到几天」（不按天数 = null） */
  cover_days?: number | null;
  since: string;
  sync_at: string | null;
  /** 建过提醒的时间；改规则算出来的没有 */
  notified_at: string | null;
  reminder_id: string | null;
  updated_at: string;
}

/** 上次处理过的库存合计（一个系统一个 SKU 一行；没货的不在里面） */
export interface StockLevel {
  sys: StockSys;
  sku: string;
  cust: string;
  onhand: number;
  out_qty: number;
  other: number;
  avail: number;
  /** 最近 7 / 30 天出库；那次同步没带动销 = null */
  q7?: number | null;
  q30?: number | null;
}

export interface StockAlertState {
  /** false = 数据库里还没有库存预警的表（0015 迁移没跑） */
  ready: boolean;
  config: StockAlertConfig | null;
  rules: StockAlertRule[];
  sys: StockAlertSys[];
  alerts: StockAlert[];
}

/** 交一次数据的结果：done 处理了的系统、held 看着不对没算的、need 该处理却没给数据的；notified 新预警数；reminder 建的提醒 */
export interface StockAlertResult {
  done: StockSys[];
  held: StockSys[];
  need: StockSys[];
  notified: number;
  reminder: string | null;
}

/** 规则表单交的：cover_days null = 跟默认，0 = 不按天数 */
export type StockAlertRuleInput = Pick<StockAlertRule, 'sys' | 'cust' | 'sku' | 'min_qty' | 'zero'> & { cover_days: number | null };
