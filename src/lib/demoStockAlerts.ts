// 演示模式的库存预警：编的四个系统库存（昨天傍晚一次同步当底数，今天早上一次同步出了几个预警）和几条规则。
// 盘古和 DZF 带了动销（7 天 / 30 天出库，SKU 工具读的 WMS「SKU动销率」），DECGN、海派没带（那边没登录）。
// 测试可以用 window.__dzfDemoStockSync({DZF: [[SKU, 客户, 在库, 待出, 别的, 7 天出库, 30 天出库]…]}) 模拟有人点了「同步库存」：
// 给了的系统整份换掉、同步时间 = 现在，下一轮检查（或者预警页上「现在检查」）就会算。
import { formatInTimeZone } from 'date-fns-tz';
import type { LevelRow, LevelsFeed } from './stockAlerts';
import { TZ, type StockAlertRule, type StockSys } from './types';

export function demoMd5(): string {
  let s = '';
  for (let i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

/** 昨天 17:05（底数） */
const YESTERDAY: Record<StockSys, LevelRow[]> = {
  B3: [
    ['A333-JUMPER-3-SHELVES-FENDERS', 'A333', 77, 0, 0, 6, 20],
    ['A333-X0023LLAJ7', 'A333', 3, 0, 0, 1, 4],
    ['A856-EU-X02', 'A856', 24, 2, 0, 3, 9],
    ['A856-EU-X03', 'A856', 12, 0, 0, 0, 2],
    ['A856-EU-X05', 'A856', 9, 1, 0, 2, 5],
    ['JQKJ-5770851', 'JQKJ', 145, 12, 0, 90, 400],
    ['JQKJ-5772681', 'JQKJ', 2, 1, 0, 0, 0],
    ['L188-MTD6N', 'L188', 16, 0, 0, 0, 6],
    ['A150-EU-P180PRO-GRAY-APP-C1', 'A150', 0, 0, 8, 0, 0],
    ['B456-CP3-RED', 'B456', 40, 3, 0, 4, 15],
  ],
  DECGN: [
    ['Y001-2506V12PRO-BLUE', 'Y001', 18, 0, 7],
    ['Y001-ZXD-2511D8-RED', 'Y001', 4, 0, 1],
    ['Y008-GL-200', 'Y008', 60, 5, 0],
    ['Y206-H2-BLACK', 'Y206', 6, 0, 0],
  ],
  HP: [
    ['H206-K10-WHITE', 'HC0001', 35, 0, 0],
    ['H206-K10-BLACK', 'HC0001', 12, 2, 0],
  ],
  DZF: [
    ['BY1173-HZ004-BLUE', 'BY1173', 30, 2, 0, 3, 10],
    ['BY1173-HZ004-DEEPBLUE', 'BY1173', 6, 0, 0, 2, 6],
    ['BY1173-HZ004-GREY', 'BY1173', 9, 0, 0, 4, 12],
    ['BY1173-HZ004-RED', 'BY1173', 1, 0, 0, 1, 3],
    ['AIR0006-1105-2-BLACK', 'AIR0006', 400, 0, 0, 180, 600],
    ['AIR0008-FX-20', 'AIR0008', 55, 4, 0, 40, 200],
    ['DZFD001-BOX-S', 'DZFD001', 300, 0, 0, 0, 0],
    ['DZFTEST-1', 'DZFTEST', 1, 0, 0, 0, 0],
  ],
};

/**
 * 今天早上 08:45：HZ004 红色没了、深蓝被订单占完，灰色只剩 4；A333-X0023LLAJ7 没了；DZFTEST 没了（设了不提醒）；
 * 卖得快起来的：AIR0008-FX-20 7 天出了 70，可用 47 只够 4.7 天；JQKJ-5770851 7 天出了 168，可用 133 只够 5.5 天。
 */
const TODAY: Record<StockSys, LevelRow[]> = {
  ...YESTERDAY,
  B3: YESTERDAY.B3.filter((r) => r[0] !== 'A333-X0023LLAJ7').map((r): LevelRow =>
    r[0] === 'A856-EU-X05' ? ['A856-EU-X05', 'A856', 7, 1, 0, 3, 6] : r[0] === 'JQKJ-5770851' ? ['JQKJ-5770851', 'JQKJ', 145, 12, 0, 168, 540] : r,
  ),
  DZF: [
    ['BY1173-HZ004-BLUE', 'BY1173', 28, 0, 0, 3, 11],
    ['BY1173-HZ004-DEEPBLUE', 'BY1173', 2, 2, 0, 3, 7],
    ['BY1173-HZ004-GREY', 'BY1173', 4, 0, 0, 5, 12],
    ['AIR0006-1105-2-BLACK', 'AIR0006', 380, 0, 0, 180, 620],
    ['AIR0008-FX-20', 'AIR0008', 51, 4, 0, 70, 230],
    ['DZFD001-BOX-S', 'DZFD001', 300, 0, 0, 0, 0],
  ],
};

/** 两次同步的数据（时间 = 昨天 / 今天 + 时:分，Berlin 时间由调用的人换算好传进来） */
export function demoFeeds(yesterdayAt: string, todayAt: string): [LevelsFeed, LevelsFeed] {
  const sync = (at: string, dt: string) => Object.fromEntries((['B3', 'DECGN', 'HP', 'DZF'] as StockSys[]).map((s) => [s, { at, dt }]));
  // 书签那台电脑上的时间（仓库在柏林）
  const dt = (iso: string) => formatInTimeZone(new Date(iso), TZ, 'MM-dd HH:mm');
  return [
    { md5: demoMd5(), sync: sync(yesterdayAt, dt(yesterdayAt)), levels: JSON.parse(JSON.stringify(YESTERDAY)) },
    { md5: demoMd5(), sync: sync(todayAt, dt(todayAt)), levels: JSON.parse(JSON.stringify(TODAY)) },
  ];
}

/** 规则：DZF 的 BY1173 低于 5、盘古的 A856 低于 8（够卖天数跟默认），DZFTEST-1 不提醒（也不按天数） */
export function demoRules(byId: string, byName: string, at: string): StockAlertRule[] {
  const r = (sys: StockSys, cust: string, sku: string, min: number | null, zero: boolean, cover: number | null = null): StockAlertRule => ({
    id: demoMd5().slice(0, 8) + '-0000-4000-8000-' + demoMd5().slice(0, 12),
    sys,
    cust,
    sku,
    min_qty: min,
    zero,
    cover_days: cover,
    updated_by: byId,
    updated_by_name: byName,
    updated_at: at,
  });
  return [r('DZF', 'BY1173', '', 5, true), r('B3', 'A856', '', 8, true), r('DZF', 'DZFTEST', 'DZFTEST-1', null, false, 0)];
}
