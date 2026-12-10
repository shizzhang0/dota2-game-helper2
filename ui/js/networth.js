import { isTauri, fetchConstant } from "./source.js";

let PRICES = null;
export function loadPrices() {
  if (!PRICES) {
    PRICES = isTauri()
      ? window.__TAURI__.core.invoke("get_item_prices")
      : fetchConstant("item_prices.json");
  }
  return PRICES;
}

const TRANSIT_TTL = 90;   // 秒（游戏时钟）：信使飞完全图也用不了这么久

/** 会被队友代拿、而官方仍按 `purchaser` 算给买方的物品。见 noteProxy。
    九局观战语料里「东西在别人包里」的全部价值几乎都是真视宝石：
    gem 出现 5013 包、单价 900，其余是烟(50)、眼(0/50)、树苗(30) 这种零头。 */
const PROXY_ITEMS = { gem: true };

/** 买到手就送一张免费 TP 的东西。合成飞鞋、升二级飞鞋各送一张。 */
const TP_GIFT_ITEMS = ["travel_boots", "travel_boots_2"];

/**
 * 飞鞋到手之后多久之内的充能增加还算赠品。
 *
 * **赠品不一定和鞋落在同一包。** 原先要求同包，实测 matchid 9009685067 的 slot8：
 * 19:59 出 `travel_boots`、**20:00** 充能才 +1，差一包就没认出来，终值多算 100。
 */
const TP_GIFT_WINDOW = 3;

/** 认"买真眼进架子"时允许的金币偏差。同一包里的被动收入约 +2，取 8 够宽也够紧。 */
const SENTRY_TOL = 8;
const SENTRY_MAX_BUY = 2;   // 一包里最多认几个真眼（眼架刚出现那一包例外，按库存上限），见 noteDispenser

/** 信使交货：自己的信使离英雄最近时不超过这么远、下一包开始远离，就算这一趟交完了（见 noteCourier） */
const COURIER_HANDOFF = 1500;
/** 交货之后再等几秒才结账——东西有时晚一包才出现在物品栏 */
const COURIER_SETTLE = 2;

/** 一笔"说不清去向的支出"至少要这么多才**无条件**记账。日常买的消耗品用掉一次的价值都在它以下（真眼 50、粉 80、药膏和 TP 100，
 *  价格表里最高就是 100；银月之晶吃掉后按 buff 算，奶酪 / 刷新碎片是肉山掉的），
 *  所以"买了看得见的东西、同一包又用掉一个消耗品"凑不出这么大的差额。 */
const SPEND_MIN = 150;
/** 小额支出从这个数起也记账，但要这一包装备栏里没有东西被用掉（2026-12-10，见 noteSpend）。
 *  取买得到的最便宜的东西的价：真眼、诡计之雾、血腥榴弹都是 50。 */
const SPEND_SMALL_MIN = 50;

/** 买活事件之后多久之内不记支出账。掉钱和事件不一定落在同一包。 */
const BUYBACK_GRACE = 5;

const DISPENSER_GRACE = 20;   // 秒：眼架被信使拿着时 GSI 看不见它，别急着把价值清零
/** 金：判"卖出 / 退款"时金钱涨幅允许偏离多少。
 *  同一包的分项进账已经先扣掉了（见 update() 里"同一包的进账先扣出来"），剩下的只有半价取整的零头，留 2。
 *  2026-12-10 之前是 20，用来吸收同包的被动工资；进账扣掉之后还留 20，"信使取走一张 TP + 同包一笔分项里没有的补刀钱"
 *  会被凑成半价卖出（9114461978 19:07：取走 100、同包多出 70）。0 / 2 / 5 在二十四对上逐段相同，10 / 20 略差 */
const SELL_TOL = 2;
/** 分项进账字段缺了（扣不了）时退回原来的 20：那时金钱涨幅里还带着工资 */
const SELL_TOL_RAW = 20;
/**
 * GSI 按来源分开报的累计进账，**和 `gold` 同一包到**：人头（含助攻）、补刀、召唤物击杀、被动工资。
 * `gold_from_shared` 是人头那一项里的一部分（助攻分到的），不能再加一遍。
 * 不在这四项里的进账：正补数涨了而补刀分项没涨的那些（约六成，推测是野怪和建筑）、神符。
 */
const EARNED_FIELDS = ["gold_from_hero_kills", "gold_from_creep_kills", "gold_from_summon_kills", "gold_from_income"];
/** 四项累计进账之和；缺任何一项返回 null（调用方照旧只看金钱差） */
function earnedSum(player) {
  let sum = 0;
  for (const k of EARNED_FIELDS) {
    const v = player?.[k];
    if (typeof v !== "number") return null;
    sum += v;
  }
  return sum;
}
/** 秒：卖出的退款最多比"储藏处少了东西"晚到多久。见 update() 里"退款晚到"那段。 */
const SALE_LAG = 5;
/** 金：退款晚到那条只认这个数以上的在途账，理由同 PART_SOLD_MIN。 */
const LATE_SALE_MIN = 200;
/** 秒：买入后多久之内卖回是全额退款（游戏规则），见 noteSpend 里"买了又撤销" */
const UNDO_WINDOW = 10;

/** 储藏处少了 V，这是「卖掉了」还是「被信使取走了」？
 *
 * 两者在 GSI 里长得一模一样（储藏处少了、装备栏没多），但**卖出会当场到账**：
 * 买入 10 秒内退全额、之后退半价；被信使取走时金钱纹丝不动。
 * 不分开的话，卖掉的东西会记进在途账继续算着，而卖得的钱也算进金钱——
 * 同一件东西算两遍，直到 TTL 超时（实测虚高整整 90 秒）。
 *
 * **宁可漏判**：漏判只是退回旧行为（虚高一个 TTL），误判则会丢掉真正的在途账、
 * 反而少算。被动收入每包才 +2，而这个信号是几百金，分得很开——
 * 传送卷轴那 100 被噪声淹掉正是反例。
 */
function soldFromStash(lost, dGold, tol = SELL_TOL) {
  if (!(dGold > 0)) return false;
  return Math.abs(dGold - lost) <= tol || Math.abs(dGold - lost / 2) <= tol;
}

/**
 * 储藏处这一包消失了几件，金钱的涨幅对不上**总价**（全价或半价）时，看其中**某几件**
 * 能不能对上：同一包里一部分卖掉、一部分被信使取走。返回卖掉那部分的价值，没有就是 0。
 *
 * 实测 9021770981 的 slot2：7:17 买大剑和一张卷轴进储藏处，7:19 两样一起消失、
 * 金钱 +1004——大剑反悔退了全款，卷轴被取走。按总价判不出卖出，两样都记进在途，
 * 卖掉的那 1000 一直多算。储藏处最多 6 格，枚举组合很便宜；取对得上的**最大**那组。
 *
 * **卖掉的那部分至少 `PART_SOLD_MIN`。** 便宜东西的价格和补刀收入在一个量级：
 * 9008173445 的 slot5 11:33 信使取走净化药水（60）和食人魔之斧，同一包补刀 +46，
 * 离药水半价 30 只差 16，落在 ±20 里就被当成卖掉了。和"放宽容差"那次是同一类误判。
 */
const PART_SOLD_MIN = 200;
function soldPart(gone, dGold, tol = SELL_TOL) {
  if (!(dGold > 0) || gone.length < 2 || gone.length > 6) return 0;
  let best = 0;
  for (let mask = 1; mask < (1 << gone.length) - 1; mask++) {
    let s = 0;
    for (let i = 0; i < gone.length; i++) if (mask & (1 << i)) s += gone[i];
    if (s >= PART_SOLD_MIN && s > best && soldFromStash(s, dGold, tol)) best = s;
  }
  return best;
}

/** prev 里有、now 里没有的那几件（按名字+充能配对，重复的逐个抵） */
/** 同 vanished，但返回物品本身 { key, cost }（在途账要知道路上是什么东西，见 picked） */
const isWard = (key) => /^ward_(sentry|observer)\|/.test(key);
function vanishedItems(prev, now) {
  const left = new Map();
  for (const x of now) left.set(x.key, (left.get(x.key) || 0) + 1);
  const out = [];
  for (const x of prev) {
    const n = left.get(x.key) || 0;
    if (n > 0) left.set(x.key, n - 1); else out.push(x);
  }
  return out;
}

/** 装备栏里有没有哪种东西比上一包少了（按名字比价值：消耗品少一次充能、整件没了都算）。
    "钱花了、看得见的资产没多那么多"有两种来历：买的东西看不见，或者买了看得见的东西、同一包又用掉了别的。
    后一种不是说不清的支出，靠这个分开（见 noteSpend 的小额支出） */
function slotUsed(prev, now) {
  const by = (list) => {
    const m = new Map();
    for (const x of list || []) { const n = x.key.split("|")[0]; m.set(n, (m.get(n) || 0) + x.cost); }
    return m;
  };
  const a = by(prev), b = by(now);
  for (const [n, v] of a) if ((b.get(n) || 0) < v) return true;
  return false;
}

function vanished(prev, now) {
  const left = new Map();
  for (const x of now) left.set(x.key, (left.get(x.key) || 0) + 1);
  const out = [];
  for (const x of prev) {
    const n = left.get(x.key) || 0;
    if (n > 0) left.set(x.key, n - 1); else out.push(x.cost);
  }
  return out;
}

/**
 * 单件物品的价值。消耗品按充能数折算——`价格 × 当前充能 ÷ 满充能`。
 * 这一个公式同时管两件事：
 *   · **用剩的**（吃树 1/3 → 30）不值一整份的钱
 *   · **叠起来的**（烟 ×2 → 100）值两份的钱
 * 表里的 charges 是"一份卖几个充能"，物品栏里的 charges 是当前实际数量，
 * 两者相除才是份数——所以**不能给它设上限**。
 * 早期版本写了 `charges <= max` 才折算，超过就退回单份价格，
 * 于是一叠两个烟只算 50。实测 2026-09-08 快速局 21:30 官方净资产就比我们多这 50。
 *
 * 注意瓶子有充能但不算消耗品，空瓶依然值全价，这里靠 consumable 标志区分。
 */
/** 没标 consumable、但**用完就没**因而官方也按充能折价的物品。
 *
 *  判据不在数据里：`ItemQuality` 只把真·消耗品标成 consumable，而瓶子、
 *  梅肯、夜叉同样有充能却**不折价**（空瓶仍值全价）。所以只能实测。
 *  九局语料里逐个查过，符合"充能减一、官方物品值就掉 cost/charges"的只有雨滴：
 *
 *  | 物品 | 按充能折价 | 不折价 |
 *  |---|---|---|
 *  | `infused_raindrop` | **86 次** | 8 次 |
 *  | `bottle` | 0 | 413 次 |
 *  | `holy_locket` | 0 | 176 次 |
 *  | `hand_of_midas` | 0 | 35 次 |
 *
 *  不折价那 8 次是同包里还有别的事在发生。 */
const CHARGE_SCALED = { infused_raindrop: true };

function itemCost(it, prices) {
  const n = it.name;
  if (!n || n === "empty") return 0;
  const info = prices[n.replace(/^item_/, "")];
  if (!info) return 0;
  const base = info.cost || 0;
  const max = info.charges;
  const scaled = info.consumable || CHARGE_SCALED[n.replace(/^item_/, "")];
  if (scaled && max > 0 && typeof it.charges === "number" && it.charges >= 0) {
    return Math.round(base * it.charges / max);
  }
  return base;
}

/**
 * 自己的全局槽位（0-9，天辉 0-4 / 夜魇 5-9）——物品的 purchaser 用的就是这套编号。
 * 注意不是 team_slot：夜魇要加 5，否则打夜魇时自己的装备会全被判成别人的。
 */
function mySlot(player) {
  if (!player || typeof player.team_slot !== "number") return null;
  return player.team_slot + (player.team_name === "dire" ? 5 : 0);
}

/** 队友塞过来让你带的东西（圣剑、宝石）不该算进自己的资产；
 *  自己买的、无主的、从敌人手里缴获的都算。
 *  槽位算错时会退化成"全都算"，也就是原来的行为，不会把资产错误地清空。 */
/**
 * 这件东西算不算持有者的钱。**官方完全按 `purchaser` 算：等于自己才算。**
 *
 * 2026-09-20 用 matchid 9006189153（观战，有官方 net_worth 当真值）验的。
 * 最硬的一例是同一件物品只有 purchaser 变了：slot0 捡起肉山掉的刷新球碎片后
 * `purchaser` 一直是 -1，官方一分不算；等它变成 0（= 他自己），官方净资产
 * **同包 +1000**。物品没变、人没变、金币没变。
 *
 * 原先这里对 `p < 0` 返回 false（= 照计），会在刚捡起肉山掉落物的那段时间
 * 虚高 1000；而"同队与否"这个分法本身也是错的——slot2 末局拿着一个从地上捡的
 * 敌方的雾（`purchaser=9`），旧规则不排除，他的终值一直虚高 50。
 * 判据就是**等于不等于自己**。改完这局十个人的终值偏差全部是 0。
 */
function notOwnedBy(it, mine) {
  if (mine === null) return false;
  const p = it.purchaser;
  if (typeof p !== "number") return false;   // 没这个字段就别猜，按自己的算
  return p !== mine;                         // 队友、敌方、无主(-1) 都不算
}

/** 魔晶值多少。价格优先查表（随版本自动更新），查不到再退回常数表。 */
function shardValue(prices, C) {
  return prices.aghanims_shard?.cost ?? C.aghsShardValue ?? 0;
}

/** 把物品栏拆成"装备栏价值 / 储藏处价值"。中立物品不花钱（价格表里也确实是 0）；
 *  传送槽每局白送一个 TP，计入会让开局虚高 100。 */
/** 传送槽里有几张卷轴。它不进 `slot`，但对"钱变成了什么"的判断是真资产。 */
function tpCharges(items) {
  const tp = (items || {}).teleport0;
  return tp && tp.name === "item_tpscroll" ? (tp.charges ?? 1) : 0;
}

/** 我自己的物品，**按名字分组**的价值。
 *
 *  为什么不能只看总和：合成会让"组件没了、成品出现"在总和里互相抵消，
 *  而记账要分得清"多出来的是什么"和"少掉的是什么"。
 *
 *  传送槽也算进来。它不进 `slot`（价值由 `boughtTp` 单独记），但买一张 TP
 *  确实是"钱变成了东西"，不算进来的话两张 TP（200 金）会被记成说不清的支出。
 */
function ownedByName(items, prices, player) {
  const mine = mySlot(player);
  const m = new Map();
  for (const [k, it] of Object.entries(items || {})) {
    if (!it || typeof it !== "object") continue;
    if (!(k.startsWith("slot") || k.startsWith("stash") || k.startsWith("teleport"))) continue;
    if (notOwnedBy(it, mine)) continue;
    const name = (it.name || "").replace(/^item_/, "");
    if (!name || name === "empty") continue;
    m.set(name, (m.get(name) || 0) + itemCost(it, prices));
  }
  return m;
}

/** 两张价值表之间**新出现**的价值（按名字逐项取正差再求和）。 */
function appearedValue(now, prev) {
  if (!prev) return 0;
  let v = 0;
  for (const [n, c] of now) v += Math.max(0, c - (prev.get(n) || 0));
  return v;
}

function itemValues(items, prices, player) {
  const mine = mySlot(player);
  let slot = 0, stash = 0, wards = 0, wardsStash = 0, dispenser = false, looseWards = 0, dispenserOnHero = false;
  const stashItems = [];   // 储藏处逐件 { key, cost }，给"同一包里卖掉一部分"用，见 soldPart
  const slotItems = [];    // 装备栏逐件 { key, cost }，到货时按物品名对在途账，见 matchArrivals
  for (const [k, it] of Object.entries(items || {})) {
    if (!it || typeof it !== "object") continue;
    if (k.startsWith("neutral") || k.startsWith("preserved_neutral") || k.startsWith("teleport")) continue;
    if (notOwnedBy(it, mine)) continue;
    const name = (it.name || "").replace(/^item_/, "");
    // 眼架的价值等于里面装的眼，而 GSI 只给 charges:1，从不说装了什么。
    // 所以它不走物品价，由 EconTracker 单独跟踪，见 dispenserValue。
    if (name === "ward_dispenser") { dispenser = true; if (!k.startsWith("stash")) dispenserOnHero = true; continue; }
    const cost = itemCost(it, prices);
    // 散装的眼要单独记：眼架合成的那一刻，它们的价值要平移进眼架。
    // **装备栏和储藏处分开数**，两处少掉的含义完全不同，见 noteDispenser。
    if (name === "ward_sentry" || name === "ward_observer") {
      if (k.startsWith("stash")) wardsStash += cost; else { wards += cost; looseWards++; }
    }
    if (k.startsWith("stash")) { stash += cost; stashItems.push({ key: `${name}|${it.charges ?? ""}`, cost }); }
    else { slot += cost; slotItems.push({ key: `${name}|${it.charges ?? ""}`, cost }); }
  }
  return { slot, stash, wards, wardsStash, dispenser, looseWards, stashItems, dispenserOnHero, slotItems };
}

/**
 * 只以永久 buff 形式存在、物品栏里看不到的东西。价格优先查表（随版本自动更新），
 * 查不到再退回常数表。
 *
 * 神杖系的真实机制（别按"吞掉物品"去理解）：
 *   · 阿哈利姆神杖 4200 是**当物品拿着**的，本身不会变成 buff，按物品价计。
 *   · 神杖 + 祝福卷轴 1600 会**自动合成为 buff**，两件物品同时从物品栏消失
 *     → 这时 buff 代表的是阿哈利姆祝福，值 5800。
 *   · 炼金术士把神杖送给队友，受赠方也是**直接得到 buff**，物品栏里从没出现过东西
 *     → 这时 buff 代表一根神杖，值 4200。
 *   · 肉山掉的祝福是当物品捡起来的，消耗后同样只剩 buff，值 5800。
 *     （7.41 已从游戏移除；下面仍认它，只为老录制回放时还能对。）
 *
 * 两种来源共用 modifier_item_ultimate_scepter_consumed 这一个名字，光看 buff 分不出，
 * 所以靠物品栏历史判断：见过祝福卷轴 / 祝福成品 / 肉山祝福 → 5800；
 * 什么都没见过（炼金送的）→ 4200。实测物品消失与 buff 出现是同一时刻切换，不会重复计。
 *
 * **修饰符名会带来源后缀**，所以下面一律用前缀匹配，不能精确查表：炼金送的那根
 * 叫 modifier_item_ultimate_scepter_consumed_alchemist。精确匹配会让这一整类静默计 0，
 * 2026-09-14 观战对账实测每人少 4200。详见 design/networth.md。
 *
 * 一律计入，不管自己买的、肉山掉的还是炼金送的——到手就是永久属性，
 * 和"队友让你代拿的物品"（随时能还回去，不计）不同。
 */
const CONSUMED_BUFFS = [
  {
    mods: ["modifier_item_ultimate_scepter_consumed"],
    api: "ultimate_scepter",
    constKey: "aghsScepterValue",
    upgrade: {
      api: "ultimate_scepter_2",
      mods: ["modifier_item_ultimate_scepter_2_consumed"],
      // **必须含普通神杖 `ultimate_scepter`**：它当物品拿着时本身不会变成 buff，
      // 所以"见过它 + buff 出现" = 升级成了祝福（5800）。只认祝福卷轴的话，
      // 买进储藏处就地合成、卷轴从没在物品栏出现过的那种，会退回 4200——
      // 2026-09-14 观战对账实测差 1600。详见 design/networth.md。
      items: ["ultimate_scepter", "ultimate_scepter_2", "ultimate_scepter_roshan",
              "recipe_ultimate_scepter_2"],
    },
  },
  { mods: ["modifier_item_moon_shard_consumed"], api: "moon_shard", constKey: "moonShardValue" },
];

/** 需要记进物品栏历史的物品名 */
const TRACKED_ITEMS = CONSUMED_BUFFS.flatMap(b => b.upgrade?.items ?? []);

/** buff 里有没有这几个修饰符之一。**按前缀比，不精确查表**——
    GSI 会给修饰符名加来源后缀（炼金送的神杖是 ..._consumed_alchemist）。
    这里前缀是安全的：..._scepter_consumed 不是 ..._scepter_2_consumed 的前缀，两档不会互吞。 */
function hasMod(buffs, mods) {
  const keys = Object.keys(buffs);
  return mods.some(m => keys.some(k => k.startsWith(m)));
}

/**
 * 净资产 = 金钱 + 装备栏 + 储藏处 + 在途 + 魔晶/神杖修正。
 *
 * "在途"是必须的：物品被信使取走后、送达前，既不在装备栏也不在储藏处，
 * GSI 完全看不见它。实测每局会造成 1~10 次凹陷，幅度 1000~5000，持续中位 6~29 秒。
 * 这里把从储藏处消失又没出现在装备栏的价值记下来，等它送达或超时再抹掉。
 *
 * 已知误差：从储藏处直接卖东西、而同一包恰好还有别的进账时认不出是卖出，
 * 会虚高最多 90 秒（见 soldFromStash；放宽容差的尝试见 design/networth.md）。
 */
export class EconTracker {
  constructor() { this.reset(); }
  reset() {
    this.prevSlot = null; this.prevStash = null; this.transit = []; this.lastClock = null;
    this.prevStashItems = null;
    this.pkt = 0;      // 包序号：在途账记下自己是哪一包记的，"退款晚到"只认更早的包
    this.proxy = [];   // 我买的、此刻不在我包里的宝石，见 noteProxy
    this.prevProxySlot = null; this.prevProxyStash = null;
    this.prevTpSlot = null;
    this.prevNames = null;         // 上一包按名字分组的物品价值，见 noteSpend
    this.seenVariants = new Set();  // 本局在物品栏里见过的吞噬类物品，用来决定按哪个价计
    this.dispenserValue = 0;        // 眼架里装的眼值多少钱（GSI 不告诉我们，只能自己跟）
    this.dispenserGone = null;      // 架子从什么时候开始看不见了（信使在送）
    this.prevWards = 0;             // 上一包装备栏里散装眼的价值，用来接住"合成眼架"那一刻
    this.prevWardsStash = 0;        // 同上，储藏处那一份（口径不同，见 noteDispenser）
    this.dispFromStash = 0;         // 眼架估值里有多少是"从储藏处平移来的"，可能要退回
    this.wardsMovedFromStash = 0;   // 这一包平移了多少，在途那边要把它从 lost 里扣掉
    this.wardsMovedFromSlot = 0;    // 同上，装备栏那一份：在途那边要把它加回 gained（架子变形时为负）
    this.pendingSentries = [];      // 看不见眼架时买的真眼，等眼架出现再并进去：{ v, at }
    this.guessedSentries = [];      // 按金额认进眼架的真眼（没亲眼看见眼）：{ v, at }。TP 送到时可能要退回，见 update() 的 TP 到货
    this.usedNow = false;           // 这一包装备栏里有东西被用掉（或用了 TP），见 slotUsed
    this.prevDispenser = false;
    this.prevLooseWards = 0;
    this.dispLastInStash = false;   // 眼架最后一次看见时是不是只在储藏处（从那儿消失 = 被信使拿走）
    this.prevGold = null;           // 上一包的金钱，用来把"卖出"和"被信使取走"分开
    this.prevEarned = null;         // 上一包的分项进账合计，见 update() 里"同一包的进账先扣出来"
    this.sellTol = SELL_TOL_RAW;    // 这一包判卖出用的容差：进账扣得掉用 SELL_TOL，扣不掉用 SELL_TOL_RAW
    this.earnedKnown = false;       // 这一包的分项进账字段齐不齐（扣不扣得掉同包进账）；小额支出只在扣得掉时记
    this.picked = [];               // 被信使从储藏处取走的东西 { key, cost, at }：在途账只记金额，这里记是什么
    this.courierD = null;           // 自己的信使离英雄多远（上一包），见 noteCourier
    this.courierCloser = false;     // 上一包是不是在靠近
    this.handoffAt = null;          // 判定交货的时刻，等 COURIER_SETTLE 秒后结账
    this.prevSlotItems = null;      // 上一包装备栏逐件，到货按名字对（matchArrivals）
    this.ttl = TRANSIT_TTL;         // 在途账期限，update() 里按模式从常数表取
    this.prevTp = null;             // 传送槽充能数
    this.prevDeaths = null;         // 上一包的阵亡数，用来认出"系统白送的那张"
    this.prevShard = false;         // 上一包有没有魔晶，用来冲销吃掉时留下的在途账
    this.prevGifts = new Set();     // 上一包身上有哪几种"买了送 TP"的东西
    this.giftAt = null;             // 最近一次拿到"送 TP 的东西"的时刻
    this.giftGiven = new Set();     // 哪几种鞋已经送过了——每种只送一次，挪回装备栏不再送
    this.giftPending = false;       // 送了但 TP 还没见涨，窗口过了就把已有的一张转成白送
    this.spend = [];                // 说不清去向的支出：钱花了、东西还没出现（见 noteSpend）
    this.lastBuyback = null;        // 最近一次自己买活的时刻，买活掉的钱不是花钱
    this.seenBuybacks = new Set();  // 买活事件去重，GSI 会连着几十包重复推同一条
    this.seenIncome = new Set();   // 赏金类事件去重，见 noteIncome
    this.undone = [];              // 认成"撤销购买"销掉的账 { at, v }，只给对账脚本看（verify_networth.mjs）
    this.incomeNow = false;        // 这一包有没有新的赏金类事件
    this.prevBase = null;           // 上一包的"非金钱资产"（不含 spend 账），给 noteSpend 做差用
    this.tpQueue = [];              // 每个充能是不是自己买的；用掉时先扣白送的
    this.boughtTp = 0;              // 其中自己花钱买的张数（由 tpQueue 派生）
    this.activeBuffs = new Set();   // 已经生效的吞噬类 buff
  }

  /** 某个吞噬 buff 当前该按多少钱计 */
  buffPrice(b, prices, C, buffs) {
    const up = b.upgrade;
    const byUpMod = !!up && hasMod(buffs, up.mods);
    const upgraded = byUpMod || (!!up && up.items.some(n => this.seenVariants.has(n)));
    return prices[upgraded ? up.api : b.api]?.cost ?? C[b.constKey] ?? 0;
  }

  /**
   * buff 刚出现的那一刻，把对应价值从"在途"账上冲销。
   * 因为物品被合成/吞噬时会从物品栏凭空消失，长得和"被信使取走"一模一样，
   * 不冲销的话这部分价值会既算进 buff、又挂在在途账上，重复计到超时为止。
   *
   * `spare`：这一包花掉、却没变成看得见的装备的钱。
   * **直接买下的阿哈利姆祝福当场就吃掉**，物品栏里一件神杖系物品都不会出现，
   * 于是按"没见过 → 炼金送的神杖 4200"算，少 1600 一直挂到终局。实测 matchid
   * 9020222524 的 slot2：31:45（死着）金钱 −5690，buff 同包出现，官方装备侧 +5800。
   * 炼金送杖时一分钱不花，所以 buff 出现的同一包有一笔离 5800 比离 4200 更近的
   * 说不清的支出，就当它是买的祝福。
   */
  noteBuffs(hero, prices, C, spare = 0) {
    const buffs = (hero || {}).permanent_buffs || {};
    for (const b of CONSUMED_BUFFS) {
      const active = hasMod(buffs, b.mods)
                     || (!!b.upgrade && hasMod(buffs, b.upgrade.mods));
      if (active && !this.activeBuffs.has(b.api)) {
        const up = b.upgrade;
        if (up) {
          const hi = prices[up.api]?.cost, lo = prices[b.api]?.cost;
          if (hi && lo && spare >= (hi + lo) / 2) this.seenVariants.add(up.api);
        }
        this.activeBuffs.add(b.api);
        this.deliver(this.buffPrice(b, prices, C, buffs));
      } else if (!active) {
        this.activeBuffs.delete(b.api);
      }
    }
  }

  /**
   * 传送卷轴：开局白送一张，**被英雄击杀时**还会再送一张，这些不计入官方净资产。
   * 但自己买的确实花了 100，要算。判据是**充能增加的这一包 `player.deaths` 涨没涨**。
   *
   * 早先用的是"充能增加时人是活的"。四局观战录制的 142 次充能增加表明
   * **`hero.alive` 比发放晚一包的有 14 次（约 10%）**，那一包还报着活着，
   * 于是判成自购、多算 100；`player.deaths` 一次都不晚。换判据后四局全量对账
   * 一致率 50.3→59.5 / 45.3→53.2 / 56.6→60.2 / 55.7→60.7，四局全赢。
   * `player.deaths` 自视角也有，且不从基线派生——这是它和上一次失败的
   * "基线掉 100"判据的本质区别，详见 docs/design/networth.md。
   *
   * 一包里涨多张又恰好阵亡时，这里把它们**全算白送**（宁可少算），
   * 与上面那组对账数字的口径一致。
   *
   * **用掉的先扣白送的那张。** 传送槽是个充能堆叠，用掉的那一张没有身份，
   * 只能靠对账反推。2026-09-08 快速局 8988706327 取七个点：全局只买过一张 TP，
   * 而官方净资产从买入那一刻起**一直算着这 100**，中间用掉过四张也没掉——
   * 只有"先扣白送"能产生这个行为。
   *
   * 早先短暂用过 FIFO，依据是另一局两个点里它 2/2、另两个模型 1/2。
   * 但**那次测量时还带着两个 bug**（消耗品叠加只算一份、眼架按固定价 50），
   * 它们各值 50~150，足以把那一个点判反。现在两个 bug 都修了，
   * 这局七个点里"先扣白送"全中、FIFO 中四个。
   */
  /**
   * 这一包是不是刚阵亡。**用 `player.deaths` 而不是 `hero.alive`**——后者比事实
   * 晚一包（142 次充能增加里有 14 次，见 `noteTp`）。阵亡这一刻金钱也会掉，
   * `noteSpend` 同样要靠它把"掉钱"和"花钱"分开。
   */
  noteDeaths(player) {
    const n = typeof player?.deaths === "number" ? player.deaths : null;
    const died = n !== null && this.prevDeaths !== null && n > this.prevDeaths;
    if (n !== null) this.prevDeaths = n;   // 漏字段时保持上一包，别误判成阵亡
    return died;
  }

  /**
   * 记下自己最近一次买活的时刻。
   *
   * **不能靠 `hero.alive` 挡买活**：买活的瞬间人就复活了，掉钱那一包 `alive`
   * 已经是 `true`。实测不挡的话，1789397873 的 slot9 买活共花 5376，
   * 终值偏差就正好炸出 5376。
   *
   * **必须去重。** GSI 会在连续多包里重复推同一条事件——实测八局里每条买活
   * 平均被推 **53.7 包**（最多 55 包，约 27 秒）。不去重的话 `lastBuyback`
   * 一路被刷到最后一包，`BUYBACK_GRACE = 5` 实际变成 **32 秒**，
   * 这期间 `noteSpend` 一分钱都不记。
   *
   * 键取 `type|time|playerid1`，和 `minimap.js` 的排眼去重一个口径。
   * （`events.js` 读的是本包的 `packet.events`，这里只拿得到缓存池合并后的
   * `state.events`，所以更需要自己去重。）
   */
  noteBuyback(state, clock) {
    const mine = mySlot(state.player);
    if (mine === null || clock === null) return;
    for (const e of Object.values(state.events || {})) {
      if (!e || e.event_type !== "generic_event" || typeof e.data !== "string") continue;
      let d;
      try { d = JSON.parse(e.data); } catch { continue; }
      if (d.type !== "CHAT_MESSAGE_BUYBACK" || d.playerid1 !== mine) continue;
      const id = `${d.time}|${d.playerid1}`;
      if (this.seenBuybacks.has(id)) continue;
      this.seenBuybacks.add(id);
      this.lastBuyback = clock;
    }
  }

  /** 这一包有没有**新的**赏金类事件（击杀、助攻、推塔、兵营、排眼、肉山、神符……）。
      `noteSpend` 判"撤销购买退款"时用：这一包的钱是赏金来的，就别当退款。去重同 noteBuyback */
  noteIncome(state) {
    this.incomeNow = false;
    for (const e of Object.values(state.events || {})) {
      if (!e || e.event_type !== "generic_event" || typeof e.data !== "string") continue;
      let d;
      try { d = JSON.parse(e.data); } catch { continue; }
      const type = String(d.type || "");
      if (!/KILL|DENY|BOUNTY|RUNE|COURIER|ROSHAN|AEGIS|STREAK/.test(type)) continue;
      const id = `${type}|${d.time}|${d.playerid1}`;
      if (this.seenIncome.has(id)) continue;
      this.seenIncome.add(id);
      this.incomeNow = true;
    }
  }

  /**
   * 这一包有没有到手一件"买了送 TP"的东西。
   *
   * **合成飞鞋、升二级飞鞋各白送一张 TP**，而且赠品和鞋在同一包到手。
   * 不认这条的话那张会被判成自购——实测 matchid 9008173445 的 slot9：
   * 8:46 出 `travel_boots`、28:41 出 `travel_boots_2`，两次的 TP 充能都在**同一包**
   * 涨了 1，而他整局没花过一分钱买 TP，终值因此一直多 200。
   *
   * 只看"名字这一包新出现"，所以鞋在格子间挪动不会误触发；升级时
   * `travel_boots` 换成 `travel_boots_2`，后者是新名字，照样认得出来。
   *
   * **鞋到手之后留一个 `TP_GIFT_WINDOW` 秒的窗口**：赠品不一定和鞋落在同一包，
   * 实测有差一包的（见那个常量的注释）。
   *
   * **只看装备栏的 6 格**（2026-09-30 改）。赠品是在鞋**进入装备栏**那一刻给的，
   * 鞋在背包（slot6~8）或储藏处时不给。实测 9021653069 的 slot9：20:34 买下飞鞋、
   * 装备栏满了进背包，20:57 挪进装备栏，TP 才在同一包 +1——原先按"出现在任何地方"
   * 算，窗口早过了，这张被当成自购，终值一直多 100。十局里 25 次赠送全部落在
   * "进装备栏"的那一包或下一包。
   *
   * **每种鞋只送一次**：从背包挪回装备栏不再送，十局里 3 次挪回，官方都没动。
   * 所以只认"第一次进装备栏"，免得挪来挪去时恰好买的 TP 被当成白送。
   */
  noteTpGift(items, clock) {
    const now = new Set();
    for (const [k, o] of Object.entries(items || {})) {
      if (!/^slot[0-5]$/.test(k)) continue;
      if (!o || typeof o !== "object") continue;
      const n = String(o.name || "").replace(/^item_/, "");
      if (TP_GIFT_ITEMS.includes(n)) now.add(n);
    }
    const fresh = [...now].filter(n => !this.prevGifts.has(n) && !this.giftGiven.has(n));
    if (fresh.length) {
      this.giftAt = clock;
      this.giftPending = true;
      for (const n of fresh) this.giftGiven.add(n);
    }
    this.prevGifts = now;
    return this.giftAt !== null && clock !== null && clock - this.giftAt <= TP_GIFT_WINDOW;
  }

  /**
   * 飞鞋送的那张**没加上**时，官方把手上已有的一张算成白送。
   *
   * 十局里第一次拿到飞鞋共 29 次，26 次 TP 当场 +1；另 3 次 TP 没涨（1→1），而官方装备价值
   * **同一包 −100**——鞋子加卷轴合成飞鞋本身不改变价值，少的只能是 TP。实测 9021653069 的
   * slot7（痛苦女王）7:02 合成飞鞋，TP 仍是 1 张，官方 −100，之后我们一直多 100。
   * 为什么没加上不清楚（冷却、张数都不一致），但官方的处理三次都一样。
   *
   * 等窗口过完再判：赠品可能晚一包到。到了就什么都不做；没到就把队列里一张自购的改成白送。
   */
  settleTpGift(gotFreeTp, clock) {
    if (!this.giftPending) return;
    if (gotFreeTp) { this.giftPending = false; return; }
    if (clock === null || this.giftAt === null || clock - this.giftAt <= TP_GIFT_WINDOW) return;
    const i = this.tpQueue.indexOf(true);
    if (i >= 0) { this.tpQueue[i] = false; this.boughtTp = this.tpQueue.filter(Boolean).length; }
    this.giftPending = false;
  }

  /** 传送槽充能变了：涨的记进队列（true = 自购、值 100），少的先扣白送。
      `free` = 这一包有没有白送的那张（阵亡 / 飞鞋）。**白送每次只有 1 张**，同一包涨了不止 1 张，多出来的是自购
      （2026-12-04）：9116384688（破晓辰星）9:40 阵亡那一包，信使正好把 9:04 买的 TP 送到，传送槽 0 → 2；
      原先整包都当白送，那 100 一直挂在眼架估值上（买时被认成两个真眼），11:02 插真眼清架子后一直少 100 */
  noteTp(items, free, clock) {
    const tp = (items || {}).teleport0;
    const ch = tp && tp.name === "item_tpscroll" ? (tp.charges ?? 1) : 0;
    if (this.prevTp === null) {
      this.tpQueue = Array(ch).fill(false);          // 首次见到的都算白送
    } else if (clock !== null && clock >= 0) {
      const d = ch - this.prevTp;
      for (let i = 0; i < d; i++) this.tpQueue.push(!(free && i === 0));
      for (let i = 0; i < -d; i++) {
        const free = this.tpQueue.indexOf(false);      // 先扣白送的
        this.tpQueue.splice(free >= 0 ? free : 0, 1);
      }
    }
    // 漏包会让队列和实际充能对不上，以实际为准；补进来的一律算白送，不虚高
    while (this.tpQueue.length > ch) this.tpQueue.shift();
    while (this.tpQueue.length < ch) this.tpQueue.unshift(false);
    this.boughtTp = this.tpQueue.filter(Boolean).length;
    this.prevTp = ch;
  }

  /**
   * 眼架里装了多少钱的眼。
   *
   * **GSI 对 `ward_dispenser` 永远只给 `charges: 1`**，装了几个眼、什么眼，
   * 一个字都不说。实测一局：22:47 买三个真眼合成眼架（150 金），26:27 又补一个
   * （200 金），而按表里的固定价 50 算，官方净资产比我们高 100~150。
   *
   * 能观测到的只有两件事，于是就靠这两件事推：
   *   · **合成的那一刻**散装的眼从物品栏消失 → 把它们的价值平移进眼架
   *   · **拿着眼架时再买眼**，新眼直接进架子、物品栏毫无变化 →
   *     只能靠 `CHAT_MESSAGE_ITEM_PURCHASE` 事件看见
   *
   * 插眼这一半**注定不精确**：minimap 的眼条目只有 `team`，没有玩家 id，
   * 也没有"插眼"事件——队友插的真眼和自己插的分不出来。所以这里按"我方插了真眼
   * 就扣"处理，扣到 0 为止。队友插眼会让我们少算，方向和修之前一样（偏保守），
   * 幅度不超过架子里的存货，且眼架一空就归零、不会跨局累积。
   * 假眼不用管，它本来就不要钱。
   */
  noteDispenser(prices, wards, wardsStash, dispenser, placedSentries, clock, paid, assetUp, died, looseWards = 0) {
    this.wardsMovedFromStash = 0;
    this.wardsMovedFromSlot = 0;
    // **眼架用完一种眼会变回散装的眼**（2026-10-22）：真眼用完剩"假眼"，假眼用完剩"真眼×N"。
    // 这一包架子没了、装备栏同时多出一摞散装眼——是变形，不是被信使拿走：剩下的眼现在按散装物品算进 slot，
    // 架子的估值要立刻清掉。原先只走下面的宽限期，散装眼和架子估值重复计 20 秒
    //（9055080104 16:12 插掉假眼、变成真眼×4，多 200）。
    // 十七份回放十人复算触发 281 次：196 次帮忙、2 次帮倒忙（都是变形后几秒内又买眼架 / 插眼又捡回，
    // 而复算那边不知道插眼），平均|差| 28.25 → 25.35；八对自视角两局变好、六局不变。
    if (!dispenser && this.prevDispenser && looseWards > this.prevLooseWards) {
      // **变出来的散装眼不是到货**（2026-10-27）。装备栏多出这摞眼，在途那边会当成信使送到了东西、冲掉一笔在途账，
      // 可它们的钱一直记在架子估值里、刚被上面清掉：9062972353 莱恩 18:41 架子变回真眼×3，同包在途里挂着风之杖配件，
      // 被冲掉 150，少算 150 直到 18:52 配件真到。**只排除架子估值那么多**：估值是 0 说明钱记在别处——
      // 储藏处买的眼被信使取走时记进了在途账、在信使上合成架子，变形出来的眼就正是那笔在途账到货。
      // 先试过全部排除：十人复算帮忙 14、帮倒忙 16；按估值封顶后帮忙 13、帮倒忙 2，平均|差| 28.40 → 28.36，
      // 那 2 次都是在途账里本来挂着的零头被旧版碰巧冲掉。十七对自视角：莱恩变好、半人马变差（同样是 60 的零头
      // 碰巧被冲掉，现在要等它 90 秒超时）、其余十五局不变
      this.wardsMovedFromSlot = -Math.min(this.dispenserValue, Math.max(0, wards - this.prevWards));
      this.dispenserValue = 0;
      this.dispFromStash = 0;
    }
    // **看不见眼架时买的真眼**（2026-10-24）。眼架在信使身上时再买真眼，眼直接进了架子，GSI 里哪儿都看不见；
    // 下面"买眼靠金币认"要求手上有架子，于是这笔钱丢了，等架子送到时估值是 0。
    // 9054076480 远古冰魄 6:06 付 100 什么都没多、6:13 架子送到估值 0，15:22 又一次，各少 100。
    // 做法：这时掉了约 50 的整数倍、看得见的东西没多，先记成待定，**不算进净资产**；
    // 之后架子出现、且估值是 0，才补进去。没出现就 `TRANSIT_TTL` 后作废；
    // 期间没花钱却多出了看得见的东西（晚到的物品，比如付钱几秒后才进储藏处的树枝），就拿它抵掉待定的。
    // 十人复算二十六份回放录制里"架子一出现估值就是 0、当时就少算"有 74 次（19 局 51 人）。
    // 逐次审查：帮忙 30 次、帮倒忙 4 次，平均|差| 28.74 → 28.60；帮倒忙最大的那次是旧版另一处多算 100
    // 正好抵消了少算的 100。十二对自视角两局变好（9054076480 平均|差| 30 → 22、终局 −50 → 0）、十局不变。
    // 试过"记下就立刻算进净资产"：帮忙 71、帮倒忙 132——看不见眼架时掉 50 的整数倍，多半不是买眼
    const sentryCost = prices.ward_sentry?.cost ?? 50;
    this.pendingSentries = this.pendingSentries.filter(t => clock === null || clock - t.at < this.ttl);
    let got = Math.max(0, assetUp - Math.max(0, paid));
    while (got > 0 && this.pendingSentries.length) {
      const t = this.pendingSentries[0], d = Math.min(t.v, got);
      t.v -= d; got -= d;
      if (t.v <= 0) this.pendingSentries.shift();
    }
    if (dispenser) {
      if (!this.prevDispenser && this.dispenserValue === 0) {
        this.dispenserValue += this.pendingSentries.reduce((a, t) => a + t.v, 0);
      }
      this.pendingSentries = [];
    } else if (!died && assetUp < sentryCost / 2) {
      for (let k = SENTRY_MAX_BUY; k >= 1; k--) {
        if (Math.abs(paid - k * sentryCost) <= SENTRY_TOL) { this.pendingSentries.push({ v: k * sentryCost, at: clock }); break; }
      }
    }
    if (!dispenser) {
      // 架子会短暂消失：被信使拿走的十几秒里 GSI 完全看不见它（实测一次 10 秒）。
      // 立刻清零就把刚合成的价值丢了，所以给一段宽限；真的用完了，
      // 上面的插眼扣减本来也已经把它扣到 0。
      if (this.dispenserGone === null) this.dispenserGone = clock;
      // **从储藏处消失的架子是被信使拿走了**（2026-11-08）：架子在储藏处里用不掉，只能被取走（或从储藏处卖掉，很少见）。
      // 信使来回常常超过 20 秒，宽限一到就把估值清掉，送到时成了 0。9080007195（天涯墨客）25:07 在储藏处买架子、
      // 25:08 被取走、25:29 清零，少 100 直到 26:14 用完。从储藏处消失的按在途账的期限等。
      // 十四局回放十人复算触发 1 次、帮忙；十五对自视角只有这局变了（≤50 92.2% → 93.3%）
      const grace = this.dispLastInStash ? this.ttl : DISPENSER_GRACE;
      if (clock !== null && clock - this.dispenserGone > grace) {
        this.dispenserValue = 0;
        this.dispFromStash = 0;
      }
    } else {
      this.dispenserGone = null;
      // **散装眼少了多少，就往架子里平移多少**——不只是刚合成那一次。
      // 原先写的是 `if (!this.prevDispenser)`，只在眼架第一次出现时平移；
      // 而后面再买眼往往是**先进物品栏、再并进已有的架子**，那部分价值就凭空蒸发了。
      // 实测 matchid 9009513738 的 slot1：25:58 一个散装真眼、28:13 三个，
      // 下一包全并进架子，我们的估值一动不动。
      //
      // 散装眼也可能是被**插掉**而不是并进架子——那种情况下面的 placedSentries
      // 会再扣一次，一加一减正好抵消，不用在这里分辨。
      //
      // **储藏处里的眼少掉，可能是并进架子、也可能是信使来取，形状一模一样。**
      // 两条路在这一刻分不开，但**后来能分开**：信使送的那份会**回到装备栏**，
      // 并进架子的不会。所以先一律当成并进架子，记住其中来自储藏处的那部分
      // （`dispFromStash`）；一旦散装眼回到装备栏，就按回来的量退回去。
      //
      // 同一包里在途账也会为这笔记一遍（储藏处少了、装备栏没多）。两边都记
      // 就是同一笔钱记两遍——实测八局里 **45 次、涉及 3500 金**，比真正的
      // "并进架子"（30 次）还多。所以把这部分从在途的 `lost` 里扣掉，
      // 用 `wardsMovedFromStash` 传过去。
      const fromSlot = Math.max(0, this.prevWards - wards);
      const fromStash = Math.max(0, this.prevWardsStash - wardsStash);
      const undo = Math.min(Math.max(0, wards - this.prevWards), this.dispFromStash);
      this.dispenserValue = Math.max(0, this.dispenserValue - undo);
      this.dispFromStash -= undo;
      this.dispenserValue += fromSlot + fromStash;
      this.dispFromStash += fromStash;
      this.wardsMovedFromStash = fromStash;
      this.wardsMovedFromSlot = fromSlot;
      // **平移进架子的眼不是"资产少了"**（2026-10-22）。`assetUp` 是装备栏 + 储藏处的增量，
      // 散装眼并进架子那一包它会少掉这部分，下面"付的钱 − 看得见的增加"就把并进去的眼
      // 又当成新买的真眼加了一遍：9054076480 13:00 储藏处一个真眼并进新眼架、同包再买一个，
      // 付 128 = 粉 80 + 真眼 50，认成了两个真眼，多 50 一直挂到架子变形。
      // 在途那边同理（`wardsMovedFromSlot`）：8:26 三个真眼并进架子的同一包信使送到 1000 的活力之球，
      // 装备栏只净增 850，在途账冲不干净，剩 150 和架子里的 150 重复计到下一次到货。
      // 二十六份回放录制十人复算触发 134 次：15 次帮忙、0 次帮倒忙、其余不变；十一对自视角三局变好、八局不变
      const up = assetUp + fromSlot + fromStash;
      const sentry = prices.ward_sentry?.cost ?? 50;
      // **眼架刚出现的那一包，按真眼的库存上限认**（2026-11-20）。一次买好几个真眼，散装的眼和新买的当场并成架子，
      // 物品栏里只看见一个架子冒出来：9096778683（冰女）17:54 四个散装真眼 + 新买 3 个、9097847064（剧毒）20:24
      // 凭空买 4 个，上限 2 都整笔漏掉（150 / 200），一直少到架子插完。架子刚出现 = 这一包刚买了眼或刚合成，
      // 付掉的钱是 50 的整数倍、看得见的东西又没多，就是真眼；一次最多只能买到库存上限（items.txt 的 ItemStockMax，
      // 7.42 真眼 8），所以上限取它，不按某个人的买眼习惯定。其余时候仍是 SENTRY_MAX_BUY。
      // 五局回放十人复算（只看触发后 2 分钟）触发 7 次全帮忙，认出 3 个的 6 次（多是普通模式里别的玩家）、4 个的 1 次；
      // 三对自视角：冰女平均|差| 61 → 46、剧毒 40 → 21 且终局 −150 → 0、斯拉达不变。所有时候都放宽多一次帮倒忙
      //（普通模式开局 0:51），不采用。**十人复算拉长到 15 分钟不能用来评估这一类**：复算那边插眼数永远传 0，
      // 架子估值只加不减，多认进去的眼永远扣不掉，窗口越长越显得帮倒忙（2026-11-20 第一次评估就是被它误导的）
      const maxBuy = this.prevDispenser ? SENTRY_MAX_BUY : (prices.ward_sentry?.stockMax ?? SENTRY_MAX_BUY);
      // **买真眼进架子只能靠金币认出来。** 原先读 `CHAT_MESSAGE_ITEM_PURCHASE`，
      // 而**买眼根本不发这个事件**——实测一整局 `id=42/43/218` 一条都没有，
      // 那条路是死代码。于是估值只能从"合成那一刻的散装眼平移"拿到一次，
      // 之后只减不增，必然漂到 0：matchid 9009513738 的 slot1（辅助）17:24 之后
      // 我们一直估 0，而官方的真值一路涨到 250。
      //
      // 判据窄且硬：**手上有架子 + 这一包掉了约 50 的整数倍 + 装备/储藏处没多东西**
      // = 钱变成了架子里的真眼。假眼不花钱，所以不会被误加。
      // **只挡阵亡那一包，不挡整个死亡期。** 普通模式阵亡会掉金币，掉的量恰好落在
      // 50 附近就会被误判成买了真眼——但掉钱只发生在死的那一刻。
      // 而**人死着的时候照样能买东西**，辅助更是死了就顺手补眼：实测把整个死亡期
      // 都挡掉，辅助那局立刻从"完全准 45.5% / 平均差 51"退回"38.6% / 79"。
      //
      // 现有的八局观战语料全是快速模式（实测 72 次阵亡金币一次没掉），
      // **这条挡板在其中测不出效果**——它是按机制加的，不是按数据加的。
      // 一次可以买不止一个。实测认到两个（100 金）三局改善、一局退 1.4、两局不变；
      // 放到三个一分不涨——买第三个的时候架子早满了。
      if (!died && up < sentry / 2) {
        for (let k = maxBuy; k >= 1; k--) {
          if (Math.abs(paid - k * sentry) <= SENTRY_TOL) { this.addSentries(k * sentry, clock); break; }
        }
      } else if (!died) {
        // **同一包里买眼又买了别的**（2026-10-04 补）。上面那条要求"装备/储藏处没多东西"，
        // 同包还买了看得见的东西就整个放弃。实测 9029221681 的 slot2（米拉娜）5:36
        // 付 166 = 两瓶净化药水 120（进储藏处）+ 一个真眼 50（并进眼架）− 4 被动收入，
        // 这个真眼被漏掉，之后一直少 50——自己打的录制和回放录制都一样。
        // 这时看"付掉的钱 − 看得见的增加"剩多少，剩下约 50 的整数倍就是进了架子的真眼。
        // 沿用上面的 ±SENTRY_TOL 和 SENTRY_MAX_BUY，没有另调参数。
        // 十一份观战录制逐次审查：触发 11 次，8 次帮忙（分布在 7 份录制）、3 次帮倒忙，
        // 那 3 次都是后面"眼架送到身上、和散装真眼合并"那步本来就多算，不是认错了眼。
        const spare = paid - up;
        for (let k = maxBuy; k >= 1; k--) {
          if (Math.abs(spare - k * sentry) <= SENTRY_TOL) { this.addSentries(k * sentry, clock); break; }
        }
      }
      this.dispenserValue = Math.max(0, this.dispenserValue - placedSentries * sentry);
    }
    this.prevWards = wards;
    this.prevWardsStash = wardsStash;
    this.prevDispenser = dispenser;
    this.prevLooseWards = looseWards;
  }

  /** 记下见过哪件升级物品——神杖和祝福可能共用 buff 名，靠这个区分 4200 还是 5800 */
  noteVariants(items) {
    for (const it of Object.values(items || {})) {
      if (!it || typeof it !== "object") continue;
      const n = (it.name || "").replace(/^item_/, "");
      if (TRACKED_ITEMS.includes(n)) this.seenVariants.add(n);
    }
  }

  update(state, prices, C, clock, placedSentries = 0) {
    // **时钟倒流 = 换局/重开，整份作废。** 和 `WardTracker` / `EventTracker` 一个口径。
    //
    // 原先这里只清 `transit` / `spend` / `prevBase` 三项。不够——留下来的是
    // **带时间戳的状态**，倒流之后时间戳落在未来，判据全部失灵：
    //
    // | 字段 | 后果 |
    // |---|---|
    // | `lastBuyback` | `clock - lastBuyback` 是大负数，恒 `<= BUYBACK_GRACE`，**支出账整局每包提前返回，彻底不工作** |
    // | `giftAt` | `clock - giftAt <= TP_GIFT_WINDOW` 恒真，整局 TP 全算白送 |
    // | `proxy[].at` | `clock - at >= TRANSIT_TTL` 恒假，代拿的宝石永不计入 |
    // | `dispenserValue` / `seenVariants` / `activeBuffs` / `prevShard` | 跨局残留 |
    //
    // `main.js` 那边靠 `info.newMatch`（matchid 变）调 `reset()`，挡得住换局，
    // 挡不住"同一 matchid 内时钟倒流"——而这个分支正是专门为它写的。
    //
    // **只认 `clock >= 0` 的倒流。** 号角前 clock 本就不单调（选人阶段先倒计时
    // 一轮，再重置到 -90 数到 0），那种不是换局，走下面的轻量分支。
    if (clock !== null && clock >= 0 && this.lastClock !== null && clock < this.lastClock - 5) {
      this.reset();
    }
    const { slot, stash, wards, wardsStash, dispenser, looseWards, stashItems, dispenserOnHero, slotItems } = itemValues(state.items, prices, state.player);
    // 在途账的期限走常数表（courierTransitSecs，分模式），缺省 TRANSIT_TTL。快速模式试过 120 / 150：
    // 十人复算帮忙 4、帮倒忙 18——在途账里难免有记错的陈账，期限越长挂得越久，真送 90 秒以上的反而少见。
    // 正常模式 130（2026-11-14，算出来的，还没有正常模式录制验证）：快速模式信使固定 1100，横穿大半张地图（约 15000）
    // 约 14 秒，90 秒里其余约 76 秒是排队、取货、英雄跑位，和速度无关；正常模式基础 290，同样距离约 52 秒，76 + 52 ≈ 130
    this.ttl = C.courierTransitSecs ?? TRANSIT_TTL;
    if (dispenser) this.dispLastInStash = !dispenserOnHero;
    const gold = (state.player || {}).gold ?? 0;
    // **同一包的进账先扣出来**（2026-12-10）。下面所有"这一包花了多少 / 多出多少"都是拿金钱和上一包比，
    // 同一包里又有进账就会把花销盖住：9111959942（沙王）22:46 买 1700 的月神头冠，同一包人头钱进了 1434，
    // 金钱只降 266，东西又直接上了信使——少算 1434 一直到送到。
    // GSI 另有按来源分开的累计进账（EARNED_FIELDS），这一包涨了多少就是这一包进了多少，
    // 把它先加到"上一包的金钱"上，后面的差值就都是扣掉进账之后的净值，别处一行不用动。
    //
    // 这四项只是进账的一部分（野怪、建筑、神符不在里面），所以算出来的花销是**下限**，只会比原来更接近。
    // 和金钱同包到、不滞后：二十四份自视角 31883 包里，"同一包既花钱又有分项进账、只多出一件有标价的东西"的 141 包，
    // 这样算出的花销和标价差 2 以内的 135 包，其余 6 包都是算少了；原来的算法一包都对不上，平均少算 356。
    // 评估见 design/networth.md「同一包的进账先扣出来」
    const earned = earnedSum(state.player);
    if (this.prevGold !== null && earned !== null && this.prevEarned !== null && earned > this.prevEarned) {
      this.prevGold += earned - this.prevEarned;
    }
    this.prevEarned = earned;
    this.sellTol = earned === null ? SELL_TOL_RAW : SELL_TOL;
    this.earnedKnown = earned !== null;
    const goldBefore = this.prevGold;   // 下面会把 prevGold 覆盖掉，noteSpend 要的是这个
    const died = this.noteDeaths(state.player);
    // 这一包花掉、却没变成看得见的装备的钱。prevSlot/prevStash 下面会被覆盖，先算好
    const spare = goldBefore === null ? 0
      : (goldBefore - gold) - ((slot - (this.prevSlot ?? slot)) + (stash - (this.prevStash ?? stash)));
    // **传送槽也要算进资产。** 它不进 `slot`（价值由 boughtTp 单独记），
    // 于是"花了 100 金、装备栏没多东西"的形状和"买了两个真眼进架子"一模一样——
    // 实测 1789397873 的 slot1 每买一张 TP 就被误加 100 眼架，一路挂到终局。
    const tpNow = tpCharges(state.items);
    const tpUp = (tpNow - (this.prevTpSlot ?? tpNow)) * (prices.tpscroll?.cost ?? 100);
    this.prevTpSlot = tpNow;
    const hadDispenser = this.prevDispenser;
    // 这一包信使从储藏处取走了东西：买下的东西可能同一秒就被取走、一帧都没在储藏处出现过（见 addSentries）。
    // 只认眼以外的东西少了：储藏处里的散装眼当场并成眼架，长得也是"储藏处少了东西"，那不是信使来过
    this.stashPickedNow = this.prevStash !== null && stash < this.prevStash
      && vanishedItems(this.prevStashItems || [], stashItems).some(x => !isWard(x.key));
    // **TP 用掉不算资产减少**（2026-12-10）：传送槽少一张是用掉了，没有钱进出，不能拿去抵这一包买的东西。
    // 原先 `+ tpUp` 带着符号：同一包里用掉一张 TP（−100）又买了件 100 以上的东西，"花掉的钱"比"资产多出来的"
    // 正好多 100，被认成又买了两个真眼。9099743625（宙斯）8:51 用掉 TP 的同一包买了两个真眼进储藏处，
    // 多记两个待定的真眼，8:58 眼架送到时并进估值，多 100 挂到 9:19。只对 TP 这一项取正：装备栏、储藏处那两项的负数是合成吃掉配件、卖出，
    // 那些要留着抵（三项都取正试过，变差，见 backlog 的 (b)）
    this.noteDispenser(prices, wards, wardsStash, dispenser, placedSentries, clock,
                       goldBefore === null ? 0 : goldBefore - gold,
                       (slot - (this.prevSlot ?? slot)) + (stash - (this.prevStash ?? stash)) + Math.max(0, tpUp),
                       died, looseWards);
    // **眼的钱还记在在途账上，就转进眼架**（2026-11-07）。储藏处的眼被信使取走记了在途，在信使身上和假眼合成眼架，
    // 送到时架子估值是 0、钱还在在途账里——之后插真眼扣不到（插眼只扣架子估值），在途 90 秒过期时又整笔丢掉。
    // 9078609155（司夜）9:37 两个真眼被取走、9:47 架子送到估值 0，9:52 插眼后多 90 挂到在途过期。
    // 架子出现、估值为 0 时，把在途里被取走的眼（`picked`）那部分转进估值。十四局回放十人复算触发 21 次：
    // 帮忙 13、帮倒忙 1；十四对自视角三局变好（9029221681 ≤100 87.1% → 97.7%）、其余不变
    if (dispenser && !hadDispenser && this.dispenserValue === 0 && clock !== null) {
      const ws = this.picked.filter(p => isWard(p.key) && clock - p.at < this.ttl);
      const v = Math.min(ws.reduce((a, p) => a + p.cost, 0), this.transit.reduce((a, t) => a + t.v, 0));
      if (v > 0) {
        this.deliver(v);
        this.dispenserValue += v;
        this.picked = this.picked.filter(p => !ws.includes(p));
      }
    }
    this.noteProxy(state.items, prices, state.player, clock);
    this.noteVariants(state.items);
    this.noteBuyback(state, clock);
    this.noteIncome(state);
    const tpFree = died || this.noteTpGift(state.items, clock);
    this.noteTp(state.items, tpFree, clock);
    this.settleTpGift(tpUp > 0 && tpFree, clock);

    // 号角前 clock_time 不单调（选人/策略阶段先倒计时一轮，再重置到 -90 数到 0），
    // 用它算超时不成立，这一段只记录状态、不做在途推断。
    // （换局重开那条已经在函数开头整份 reset 掉了，不再在这里兜。）
    if (clock === null || clock < 0) {
      this.transit = [];
      this.spend = [];
      this.prevBase = null;
      this.prevSlot = slot;
      this.prevStash = stash;
      this.prevStashItems = stashItems;
      this.prevSlotItems = slotItems;
      this.prevGold = gold;
      this.lastClock = clock;
      return this.total(state, prices, C, slot, stash);
    }
    this.lastClock = clock;
    this.pkt++;

    if (this.prevStash !== null) {
      // 减掉刚平移进眼架的那部分：储藏处少的是它，不是信使取走的（见 noteDispenser）
      const lost = this.prevStash - stash - this.wardsMovedFromStash;
      // **到货按物品名对**（2026-11-13）：每一包先认"在途里的那件到了"、销它那份，剩下的增量才按金额销。
      // 原先装备栏多了就按金额一锅端，不管到的是什么：9088350659（撼地者）20:45 能量球和两个真眼一起被取走，
      // 能量球进了在途、真眼记成待定；20:54 真眼送到，又被当成到货冲掉能量球 100，少 100 挂到 22:18。
      // 另一个漏洞也一起堵上：到货那一包储藏处恰好也少了东西时，走的是下面"记账"那支，到货完全不销账，留成陈账。
      // 十四局回放十人复算：在途账出现分歧 23 次，帮忙 19、帮倒忙 4，平均|差| 34.96 → 33.90；
      // 十七对自视角三局变好（撼地者平均|差| 19 → 13、宙斯 13 → 9）、幽鬼 22 → 24（一笔大药陈账以前被碰巧冲掉一半）、其余不变
      const arr = this.matchArrivals(slotItems);
      const gained = slot - this.prevSlot + this.wardsMovedFromSlot - arr.matched;   // 装备栏增加的价值（并进眼架的眼不算少，见 noteDispenser）
      const back = stash - this.prevStash;      // 储藏处变多了多少
      const paid = this.prevGold - gold;        // 这一包花了多少
      const dGold = gold - this.prevGold;
      // **退款晚到。** 储藏处少了东西和卖得的钱不一定落在同一包：前几包记下的在途账，
      // 这一包金钱正好涨回它的全价或半价，就是卖掉了，撤掉那笔账。实测 matchid
      // 9020222524 的 slot5：27:56 买羊刀进储藏处、27:58 消失、28:00 才退回 5208，
      // 按信使取走记账，多算 5200 挂了 90 秒。九局语料加这条后**九局全升、零退步**。
      // 只认更早的包记的账（`t.n < this.pkt`），同一包的已经由下面的判断管了。
      //
      // **只认全价、且至少 `LATE_SALE_MIN`**（2026-10-03 收紧）。逐次审查这条规则时发现：
      // 64 次触发里 54 次帮倒忙，几乎全是 50~200 的小钱（一半是 100 的 TP）被同包的补刀、
      // 助攻收入凑巧对上，其中不少对的是"半价"。"刚买就退"按游戏规则是 10 秒内全额，
      // 半价卖出的东西早在储藏处待过，同一包的由下面的判断管；200 以下和每包几十到一百多
      // 的收入分不开（同 `PART_SOLD_MIN`）。收紧后两次大的真退款（1350、400）都还在。
      if (dGold > 0) {
        const i = this.transit.findIndex(t => t.n < this.pkt && clock - t.at <= SALE_LAG
                                              && t.v >= LATE_SALE_MIN
                                              && Math.abs(dGold - t.v) <= this.sellTol);
        if (i >= 0) this.transit.splice(i, 1);
      }
      if (lost > 0 && gained < lost && !soldFromStash(lost, dGold, this.sellTol)) {
        // 同一包里卖掉一部分、另一部分被取走：卖掉的那部分不进在途账
        const sold = soldPart(vanished(this.prevStashItems || [], stashItems), dGold, this.sellTol);
        const v = lost - sold - Math.max(0, gained);
        if (v > 0) this.transit.push({ v, at: clock, n: this.pkt });
        if (v > 0) {
          // 刚平移进眼架的眼不是被取走的（见 noteDispenser 的 wardsMovedFromStash）
          let moved = this.wardsMovedFromStash;
          for (const x of vanishedItems(this.prevStashItems || [], stashItems)) {
            if (moved > 0 && isWard(x.key)) { moved -= x.cost; continue; }
            this.picked.push({ key: x.key, cost: x.cost, at: clock, n: this.pkt });
          }
        }
      } else if (gained > 0) {
        const v = Math.min(gained, arr.unmatched);       // 装备栏变多 = 在途的东西到货了（按名字对上的已经销过）
        if (v > 0) this.deliver(v);
      } else if (back > 0 && paid < back / 2) {
        // **东西回到储藏处了，也要冲销。** GSI 里储藏处的物品会闪——同一件东西
        // 隔几包消失一次再出现。每次消失都记一笔在途，而它回来时若只看装备栏
        // 就永远冲销不掉，幽灵一直挂到 90 秒 TTL 到期。实测 1789386225 的 slot3：
        // 23:15 买的 2000 的 hyperstone 在 23:15/16/18/20 四包里闪了两轮，
        // 比赛 23:48 结束，幽灵没等到过期，终值就多了 2000。
        //
        // `paid < back / 2` 是为了把**买进储藏处**排除掉：那是新东西，
        // 不是在途的那件回来了，冲销它会把真的在途账抹掉。
        //
        // **只冲销"正是之前被取走的那件"**（2026-11-07）。光靠 `paid < back / 2` 挡不住同一包有进账的购买：
        // 十四局回放十人复算里这条触发 188 次，只有 33 次是真闪回来，155 次是新买的东西，其中 19 次冲掉了
        // 别的在途账（9078609155 司夜 22:26 买风之杖配件、同包进了赏金，冲掉 225，接着又一次，少算 900）。
        // 现在按物品名对：新出现在储藏处的东西，在 `picked` 里（被信使取走过）才冲销它那份。
        // 逐次审查：触发 155 次，帮忙 16、帮倒忙 3——那 3 次都是旧版误冲恰好抵掉了别处已有的误差
        let ret = 0; const from = [];
        for (const x of vanishedItems(stashItems, this.prevStashItems || [])) {   // 这一包储藏处新出现的
          const i = this.picked.findIndex(p => p.key === x.key);
          if (i < 0) continue;
          ret += x.cost; from.push({ n: this.picked[i].n, v: x.cost }); this.picked.splice(i, 1);
        }
        if (ret > 0) this.deliver(Math.min(back, ret), from);
      }
      // 挂起的"真眼还是被立刻取走的东西"到期也没被认领：按真眼算进眼架（见 addSentries）
      for (const t of this.transit) if (t.ambig && clock - t.at >= this.ttl) this.dispenserValue += t.v;
      this.transit = this.transit.filter(t => clock - t.at < this.ttl);
      this.picked = this.picked.filter(p => clock - p.at < this.ttl);
      this.noteCourier(state, prices, clock);
      // **信使把 TP 送进了传送槽，要销掉它在储藏处消失时记的那笔在途账。**
      // 传送槽不算进 `slot`，上面"装备栏变多 = 到货"那条管不到它；而 noteTp 又会把这张
      // 当成自购的记上 100——同一张 TP 记了两遍，直到在途账超时。常见的形状是传送途中
      // 买一张：手上那张正在用，新买的进了储藏处，信使取走，几秒后到手。实测
      // 9021653069 的 slot9：16:23 买进储藏处、16:24 被取走、16:32 进传送槽，之后一直多 100。
      // 只销**金额是 TP 整数倍、且不超过这次到手张数**的账，别的在途东西不碰。
      // 白送的那张（阵亡 / 飞鞋，每次 1 张）不是信使送来的，扣掉；同包多涨的照样销（见 noteTp）
      const cost = prices.tpscroll?.cost ?? 100;
      const paidUp = tpUp - (tpFree ? cost : 0);
      if (paidUp > 0) {
        let left = paidUp;
        for (let i = this.transit.length - 1; i >= 0 && left > 0; i--) {
          const v = this.transit[i].v;
          if (v > 0 && v <= left && v % cost === 0) { this.transit.splice(i, 1); left -= v; }
        }
        // **在途账里没有这张 TP，那买它的钱当初可能被认成了真眼**（2026-12-10）。拿着眼架在外面买 TP，东西直接上了信使、
        // 哪儿都看不见，形状和"买了两个真眼进架子"一模一样（付 100、看得见的东西没多），当时只能认成真眼；
        // 现在 TP 送到了，noteTp 又按自购记 100，同一笔钱算两遍，一直到架子插空才对回来。
        // 9116384688（破晓辰星）9:04 买、9:40 送到、11:02 插空，多 100 共 81 秒。
        // 这时把期限内那笔"按金额认出来的真眼"从估值里退掉。条件都是硬的：这一包没花钱（不是当场在商店买的）、
        // 支出账是空的（否则这张 TP 的钱记在那边，noteSpend 会按到货销掉）、那笔金额正好是 TP 价的整数倍且不超过到手张数。
        // 回放十人复算触发 6 次（5 局）全帮忙、0 次帮倒忙，平均|差| 11.63 → 11.57；
        // 二十四对自视角只有破晓辰星这一次，那 81 秒对上了，另多 1 秒抖动
        this.guessedSentries = this.guessedSentries.filter(g => clock - g.at < this.ttl);
        if (left > 0 && !this.spend.length && goldBefore !== null && goldBefore - gold < cost / 2) {
          for (let i = this.guessedSentries.length - 1; i >= 0 && left > 0; i--) {
            const v = this.guessedSentries[i].v;
            if (v <= left && v % cost === 0) {
              this.dispenserValue = Math.max(0, this.dispenserValue - v);
              this.guessedSentries.splice(i, 1);
              left -= v;
            }
          }
        }
      }
    }
    this.usedNow = tpUp < 0 || slotUsed(this.prevSlotItems, slotItems);
    this.prevSlot = slot;
    this.prevStash = stash;
    this.prevStashItems = stashItems;
    this.prevSlotItems = slotItems;
    this.prevGold = gold;
    this.noteBuffs(state.hero, prices, C, spare);
    this.noteShard(state.hero, prices, C);
    const out = this.total(state, prices, C, slot, stash);
    this.noteSpend(out, gold, goldBefore, clock, died, state.hero,
                   ownedByName(state.items, prices, state.player));
    out.undone = this.undone;   // 只给对账脚本看，覆盖层不读
    return out;
  }

  /**
   * 说不清去向的支出：**钱花了，而我们能看见的资产一点没多。**
   *
   * 两种真实情况会这样，自视角下形状完全相同：
   *
   * 1. **买了但东西还没出现。** 在外面买东西，金钱立刻扣，而物品要过几十秒才
   *    出现在储藏处——实测 matchid 9006189153 的 slot4：29:19 花掉 2000，
   *    30:16 才出现 `stash0:lesser_crit`，**整整 57 秒**。官方从掏钱那一刻就算着。
   * 2. **买了给队友带。** 官方按 `purchaser` 算在买方头上，而 GSI 只给我们各人
   *    自己物品栏里的东西——买方这边东西压根不会出现。slot8 买 900 的真视宝石
   *    给 slot7 带，三段共 620 秒一直低 900。
   *
   * 两种共用一套账：东西出现时冲销（第 1 种），不出现就一直留着（第 2 种，
   * **而官方也一直算着，所以留着才是对的**）。因此这本账**不设 TTL**——
   * 与信使在途那本不同，那本的前提是"东西一定会到"。
   *
   * **必须挡住阵亡**：死了也会掉钱，那不是花钱。用 `player.deaths` 判，
   * 不用 `hero.alive`（后者晚一包，正好错过掉钱那一刻）。
   */
  noteSpend(out, gold, goldBefore, clock, died, hero, names) {
    const ledger = this.spend.reduce((a, t) => a + t.v, 0);
    const base = out.networth - gold - ledger;      // 不含金钱、也不含这本账的资产
    const prev = this.prevBase;
    const prevNames = this.prevNames;
    this.prevBase = base;
    this.prevNames = names;
    if (prev === null || goldBefore === null) return;

    // 死着的时候不记账也不冲销：阵亡会掉钱，**买活更会**——而买活的钱官方不算
    // （实测 1789397873 的 slot9 买活共 5376，正是不挡时终值炸出来的那个数）。
    // 阵亡那一包用 deaths 判（alive 晚一包，正好错过掉钱那一刻），
    // 之后整段死亡期用 alive 判（这时它已经不滞后了）。
    const dead = died || hero?.alive === false
                 || (this.lastBuyback !== null && clock - this.lastBuyback <= BUYBACK_GRACE);
    const spent = dead ? 0 : goldBefore - gold;     // 掉的钱不是花的钱

    // 冲销仍按资产总值的增量走。**试过"扣掉这一包自己付过的钱"再冲销**
    // （理由是买件看得见的东西不该去销旧账），实测更差：9006189153 的 `=0`
    // 从 70.9% 掉到 66.1%、平均|差| 44→56、终值 0→689，其余各局基本不动。
    const got = base - prev;
    if (got > 0) this.deliverSpend(got);

    if (dead) { out.networth = out.networth - ledger + this.spend.reduce((a, t) => a + t.v, 0); return; }

    // **买了又撤销，退款要把这笔账销掉**（2026-10-21）。买入 10 秒内卖回是全额退款（游戏规则），
    // 东西没出现过、钱又回来了——不销的话退回来的钱进了金钱，这笔账还挂着，同一笔钱算两遍，
    // 而这本账没有 TTL，要等下一次买东西冲销。实测 9054110537 12:52 花 996、12:54 退回 1004，
    // 一路多算 1000 到 13:26。储藏处那本在途账有同样的"退款晚到"（见 update()），这本以前没有。
    // **这一包有赏金类事件就不认**：十人复算里两次误判都是同包的推塔赏金（292 对 298）、
    // 助攻赏金（258 对 250 的巫师帽）凑巧对上。加这个条件后八对自视角 + 十七份回放十人复算，
    // 触发 2 次、都对，零误判
    const gain = gold - goldBefore;
    if (gain >= LATE_SALE_MIN && !this.incomeNow) {
      const i = this.spend.findIndex(t => clock - t.at <= UNDO_WINDOW && Math.abs(gain - t.v) <= this.sellTol);
      if (i >= 0) { this.undone.push({ at: clock, v: this.spend[i].v }); this.spend.splice(i, 1); }
    }

    // **"东西出现了没有"要按物品身份判，光看资产总值会漏。**
    // `got` 是资产总值的增量，同一包里**卖掉的东西**会把它压低，于是"边卖边买"
    // 凭空记出一笔假账：实测 1789397873 的 slot1 在 17:26 卖掉 505 的空灵挂饰
    // （回 252）同时买了 2200 的两个大件，净支出 1946 而 `got` 只有 1695，
    // 多记了 251。按名字看"新出现的物品值多少钱"是 2200 ≥ 1946，一分钱都不欠。
    //
    // 两个口径**取大的那个**，谁能解释掉这笔钱就听谁的：
    // `appeared` 看不见在途账和眼架的增量（它们不在物品栏里），`got` 看不见
    // 被卖掉/被合成吃掉的部分。八局对账里取大的一档 `=0` 五升三平零退，
    // 平均|差| 四升三平，8988783173 的终值 448→200。
    const appeared = appearedValue(names, prevNames);
    const missing = spent - Math.max(appeared, got, 0);
    if (spent >= SPEND_MIN && missing >= SPEND_MIN) this.spend.push({ v: missing, at: clock });
    // **小额支出也记账**（2026-12-10）。在外面买吃树（90）、粉（80）、TP（100）、一两个真眼，东西直接上信使，
    // 送到之前一直少这么多；二十四对自视角里 10 秒上下的偏差段大半是它。原先 150 以下一律不记，
    // 是因为花掉的钱里混着同包进账、量不准（见 design/networth.md「所以 150 是个经验值」）；
    // 同包进账先扣出来之后（update() 开头），量到的就是标价本身，那条理由没有了。
    // 多一个条件：**这一包装备栏里没有东西被用掉**。"买了看得见的东西、同一包又用掉一个消耗品"
    // （用掉诡计之雾的同一包又买一个）也是"钱花了、资产没多"，那不是说不清的支出。
    // 直接把 SPEND_MIN 降到 50 在回放十人复算里是变差的（11.63 → 12.00），差就差在这个条件和大额条目的零头。
    // 二十四对自视角：变好 48 段、变差 3 段（各 1 秒），平均|差| 12.45 → 11.30；
    // 回放十人复算 11.63 → 11.10，≥10 秒的段变好 138、变差 34——变差的是东西送到当场用掉、回放两秒一包里
    // 一帧都没出现过，这笔账多挂到下一次到货；自视角抽成两秒一包能复现，一秒一包时没有。
    // 分项进账字段缺了（扣不掉同包进账）就不记：那时量到的钱还是不准的，退回原来的 150
    else if (this.earnedKnown && missing >= SPEND_SMALL_MIN && missing < SPEND_MIN && !this.usedNow) {
      this.spend.push({ v: missing, at: clock, small: true });
    }
    out.networth = out.networth - ledger + this.spend.reduce((a, t) => a + t.v, 0);
  }

  /** 东西终于出现了，按先进先出冲销这本账。 */
  /**
   * 东西终于出现了，按先进先出冲销这本账。
   *
   * **交付之后剩下的零头要扔掉。** 建账时金额是拿"上一包金币 − 这一包金币"估的，
   * 同一包里的进账会让它偏大；交付时按物品的真实价扣，于是总会剩一点。
   * 零头不扔就再也不会被冲销，**一局下来只增不减**。扔掉之后六局对账的各档命中率
   * 一致小幅改善（`=0` 最多 +0.7 个点，平均|差| 最多 −1）。
   *
   * 判据用建账门槛本身：条目建起来时至少 `SPEND_MIN`，被交付到只剩这个数以下，
   * 说明东西已经到了，**剩下的是估算误差，不是还在路上的东西**。
   * 小额条目（`small`）同理，用它自己的门槛 `SPEND_SMALL_MIN`。
   */
  deliverSpend(value) {
    for (const t of this.spend) {
      const d = Math.min(t.v, value);
      t.v -= d; value -= d;
      if (value <= 0) break;
    }
    this.spend = this.spend.filter(t => t.v >= (t.small ? SPEND_SMALL_MIN : SPEND_MIN));
  }

  /**
   * 魔晶吃掉的那一刻，把它从在途账里冲销掉。
   *
   * 买来的魔晶先在物品栏里待十几到二十秒，吃掉时**从物品栏消失而金币不动**——
   * 这正是"被信使取走"的形状，于是被记成在途；同时 `hero.aghanims_shard` 翻真，
   * `total()` 又加一次 1400。**重复计，直到在途账 90 秒 TTL 到期。**
   *
   * 2026-09-20 在 matchid 9006189153 里三例全中，起止精确到秒：
   * slot3 物品 22:49 消失 / 标志 23:03 / 虚高到 24:18（22:49+90 = 24:19）·
   * slot7 25:24 / 25:41 / 26:54（= 25:24+90）· slot0 28:05 / 28:28 / 29:34（= 28:05+90）。
   *
   * 吞噬类 buff 早就在 `noteBuffs` 里这么冲销了；魔晶不走 `CONSUMED_BUFFS`
   * （它是 `total()` 里单独加的），所以一直漏掉。
   */
  noteShard(hero, prices, C) {
    const has = !!(hero || {}).aghanims_shard;
    if (has && !this.prevShard) this.deliver(shardValue(prices, C));
    this.prevShard = has;
  }

  /** 我买的真视宝石不在我包里了 —— 官方还照算给我，我们也得照算。
   *
   * **官方净资产按 `purchaser` 认人**，东西在谁手上不影响。辅助买了宝石让核心
   * 背着（或者死了掉在地上）是常规操作，这时自视角就什么也看不见了。
   * 实测 matchid 9006189153 的 slot2：27:46 宝石转给队友，一直到终局 15 分钟，
   * 我们一路低 900。
   *
   * **只跟宝石。** 原本想做成通用的"东西没了就继续算"，做不成：物品从包里消失
   * 最常见的原因是**被合成吃掉**，而组件不会再以同名回来，没有配方表就分不清
   * 它和"送人了"。实测通用版把平均偏差从 39 炸到 1687，加了一堆补丁（总值不降、
   * 成品按金额吸收组件、buff 物品豁免）之后仍然三局退步。
   * 而语料说这一类的钱几乎全在宝石上——宝石不是任何东西的组件，也不是消耗品，
   * 单跟它就够，且没有上面那些坑。
   *
   * 只接管 `TRANSIT_TTL` 之后的时间段：前 90 秒归在途账管（信使在送），不重叠。
   */
  noteProxy(items, prices, player, clock) {
    const mine = mySlot(player);
    let inSlot = 0, inStash = 0;
    for (const [k, it] of Object.entries(items || {})) {
      if (!it || typeof it !== "object") continue;
      if (!(k.startsWith("slot") || k.startsWith("stash"))) continue;
      if (notOwnedBy(it, mine)) continue;
      const name = (it.name || "").replace(/^item_/, "");
      if (!PROXY_ITEMS[name]) continue;
      if (k.startsWith("stash")) inStash++; else inSlot++;
    }
    const pSlot = this.prevProxySlot ?? inSlot;
    const pStash = this.prevProxyStash ?? inStash;
    this.prevProxySlot = inSlot;
    this.prevProxyStash = inStash;
    if (clock === null) return;
    const held = inSlot + inStash, prev = pSlot + pStash;
    // 回到包里了：销账。（装备栏↔储藏处之间挪动不算离开，held 不变）
    for (let i = held - prev; i > 0 && this.proxy.length; i--) this.proxy.shift();
    // 离开包里了。**真视宝石不能卖**，离开物品栏只能是给了人或阵亡掉落，一律接着算。
    //
    // 原先这里有一道"同一包金钱涨了半价以上就当卖掉、不算"的豁免（2026-10-16 去掉）。
    // 宝石卖不掉，这道豁免只会误伤：手递手给队友的那一包恰好有人头 / 助攻进账，
    // 这颗宝石就整局不计、一直少 900。二十份录制里宝石离开物品栏 19 次，它一次都没触发过。
    //
    // **从哪一侧离开决定什么时候开始算。** 从储藏处离开的，在途账会为它记一笔
    // （`lost = prevStash - stash`），所以让位 `TRANSIT_TTL` 秒免得重复；
    // 而**从装备栏离开的，在途账那三条分支一条都不触发**——`lost` 只看储藏处，
    // 金币也没掉，`noteSpend` 同样不记。这一类前 90 秒完全没人接管，
    // 面板会先凹一个 900 的坑再自己涨回来。实测八局里宝石离开物品栏 13 次，
    // **6 次是从装备栏直接走的**（辅助买了宝石手递手给核心，这最常见），
    // 那 6 次立刻开始算。
    let fromSlot = Math.max(0, pSlot - inSlot);
    for (let i = prev - held; i > 0; i--) {
      const bySlot = fromSlot > 0;
      if (bySlot) fromSlot--;
      this.proxy.push({ at: clock, now: bySlot });
    }
  }

  proxyValue(prices, clock, gameState) {
    // **官方赛后就不算了**：实测 9006189153 进 POST_GAME 的那一包，slot2 的净资产
    // 当场掉 899，而宝石还在队友包里。跟着它一起不算，否则终值凭空多 900。
    if (clock === null || gameState === "DOTA_GAMERULES_STATE_POST_GAME") return 0;
    const cost = prices.gem?.cost ?? 900;
    return this.proxy.reduce((a, t) => a + (t.now || clock - t.at >= this.ttl ? cost : 0), 0);
  }

  total(state, prices, C, slot, stash) {
    const p = state.player || {}, h = state.hero || {};
    const inTransit = this.transit.reduce((a, t) => a + t.v, 0);
    let nw = (p.gold ?? 0) + slot + stash + inTransit + this.dispenserValue
           + this.proxyValue(prices, this.lastClock, (state.map || {}).game_state)
           + this.spend.reduce((a, t) => a + t.v, 0)
           + this.boughtTp * (prices.tpscroll?.cost ?? 100);
    if (h.aghanims_shard) nw += shardValue(prices, C);
    const buffs = h.permanent_buffs || {};
    for (const b of CONSUMED_BUFFS) {
      const up = b.upgrade;
      // 门槛只看 buff 是否真的存在。物品栏历史仅用于决定价格档次——
      // 若拿它当"buff 已生效"的依据，卷轴还在包里时会物品价和 buff 价重复计。
      const byMod = hasMod(buffs, b.mods);
      const byUpMod = !!up && hasMod(buffs, up.mods);
      if (!byMod && !byUpMod) continue;
      nw += this.buffPrice(b, prices, C, buffs);
    }
    return { networth: nw, gpm: p.gpm ?? 0, xpm: p.xpm ?? 0 };
  }

  /**
   * 到货按物品名对：装备栏这一包每种东西多出来多少，名字在 `picked`（被信使取走过）里的就是在途的那件到了，
   * 当场销它那份，返回 { matched, unmatched }。unmatched 是对不上名字的非眼增量（组装：配件在信使身上、
   * 到手合成了大件，名字对不上，只能按金额）；眼对不上名字一律不算到货（待定的真眼、眼架变出来的眼都不在在途账里）。
   */
  matchArrivals(slotItems) {
    const byName = (list) => {
      const m = new Map();
      for (const x of list || []) { const n = x.key.split("|")[0]; m.set(n, (m.get(n) || 0) + x.cost); }
      return m;
    };
    const now = byName(slotItems), before = byName(this.prevSlotItems);
    let matched = 0, unmatched = 0;
    const from = [];       // 认领到的那几件是哪几笔在途账记下的，deliver 先从它们扣
    for (const [name, v] of now) {
      const d = v - (before.get(name) || 0);
      if (d <= 0) continue;
      let take = 0;
      for (let i = 0; i < this.picked.length && take < d;) {
        if (this.picked[i].key.split("|")[0] === name) {
          take += this.picked[i].cost; from.push({ n: this.picked[i].n, v: this.picked[i].cost }); this.picked.splice(i, 1);
        }
        else i++;
      }
      matched += Math.min(d, take);
      if (d > take && name !== "ward_sentry" && name !== "ward_observer") unmatched += d - take;
    }
    if (matched > 0) this.deliver(matched, from);
    return { matched, unmatched };
  }

  /** 拿着眼架时付了 50 的整数倍、看得见的东西没多——原先一律当成真眼进了架子。可**同一包里信使正从储藏处取走东西**时，
      这笔钱也可能是买了别的东西、同一秒就被取走（一帧都没在储藏处出现过）。这时先挂进在途账（`ambig`）：
      送来的是 TP 之类，TP 到货那段会把它当在途销掉；信使交完货也没被认领，或者到期，才按真眼算进架子。 */
  addSentries(v, clock) {
    if (this.stashPickedNow) {
      // n 给 -1：不能和同一包被取走的东西撞号，否则那件到货时会先从这笔扣（deliver 按 n 认领）
      this.transit.push({ v, at: clock, n: -1, ambig: true });
      return;
    }
    this.dispenserValue += v;
    this.guessedSentries.push({ v, at: clock });
  }

  /** 自己的信使交完货了，这一趟带来、却没在物品栏里出现的消耗品是到手就用掉了，从在途账划掉（2026-11-22）。
      药膏、净化药水送到身上不到一秒就被喝掉，GSI 每秒一包，物品栏里一帧都没有它，在途账只能挂到期限：
      9099623530（撼地者）1:54、2:51 各取走一瓶药膏，信使 2:00 / 3:02 贴到身边（856 / 640）后掉头，药膏始终没出现。
      判据：自己的信使离英雄最近时在 COURIER_HANDOFF 以内、下一包开始远离 = 这一趟交完了；再等 COURIER_SETTLE 秒，
      这之前被取走、还没按名字认领到的消耗品（眼和 TP 不算，它们另有去处）就划掉。也顺带清掉合成时被吃掉的配件
      （树枝和魔棒卷轴一起送来、到手就成了魔棒，"树枝"永远不会出现）。
      回放里认不出信使是谁的，十人复算评估不了，只能看自视角：九对里触发 5 次全在撼地者和拉比克 9099796496，
      撼地者平均|差| 23 → 7、拉比克 23 → 20，其余七局一模一样。认不出自己的信使（死了之类）就不触发，和原来一样等期限 */
  noteCourier(state, prices, clock) {
    const team = state.player?.team_name === "dire" ? 3 : 2;
    const h = state.hero;
    // 自己的信使在小地图上的图标和队友的不一样（队友的是 minimap_plaincircle）
    const c = Object.values(state.minimap || {}).find(o => o && o.unitname === "npc_dota_courier"
                                                       && o.team === team && o.image !== "minimap_plaincircle");
    if (!c || typeof h?.xpos !== "number" || h.alive === false) { this.courierD = null; this.courierCloser = false; return; }
    const d = Math.hypot(c.xpos - h.xpos, c.ypos - h.ypos);
    const prev = this.courierD;
    if (prev !== null && d > prev && this.courierCloser && prev <= COURIER_HANDOFF && this.handoffAt === null) this.handoffAt = clock;
    this.courierCloser = prev !== null && d < prev;
    this.courierD = d;
    if (this.handoffAt === null || clock - this.handoffAt < COURIER_SETTLE) return;
    const at = this.handoffAt;
    this.handoffAt = null;
    // 挂起的那几笔这一趟没被认领（没送来 TP 之类）：钱是进了眼架的真眼
    for (const t of this.transit) if (t.ambig && t.at < at) { this.dispenserValue += t.v; t.v = 0; }
    for (let i = 0; i < this.picked.length;) {
      const p = this.picked[i], name = p.key.split("|")[0];
      if (p.at < at && prices[name]?.consumable && !/^ward_|^tpscroll$/.test(name)) {
        const t = this.transit.find(t => t.n === p.n && t.v > 0);
        if (t) t.v = Math.max(0, t.v - p.cost);
        this.picked.splice(i, 1);
      } else i++;
    }
    this.transit = this.transit.filter(t => t.v > 0);
  }

  /** 销掉在途账。`from` 是按物品名认领到的那几件各自属于哪一笔（picked 记的 n），**先从那几笔扣，剩下的才从最早的扣**。
      （2026-11-22）原先一律从最早的扣：被立刻用掉、自视角看不见到货的药膏留在最早那笔里，后来别的东西到货时
      扣掉的正是这笔药膏，零头挪到新记的那笔上，陈账就这样一路续命。9099623530（撼地者）两瓶药膏 1:54 被取走、
      到手就喝掉，那 200 本该 90 秒过期，5:06 秘法鞋卷轴到货扣的是它、5:38 真眼到货又扣一次，多 200 挂到 6:25。
      十一局回放十人复算触发 3 次、全帮忙，平均|差| 15.73 → 15.49；九对自视角撼地者 43 → 23、其余八局一模一样 */
  deliver(value, from = []) {
    for (const f of from) {
      const t = this.transit.find(t => t.n === f.n && t.v > 0);
      if (!t) continue;
      const d = Math.min(t.v, f.v, value);
      t.v -= d; value -= d;
      if (value <= 0) break;
    }
    for (const t of this.transit) {
      if (value <= 0) break;
      const d = Math.min(t.v, value);
      t.v -= d; value -= d;
      if (value <= 0) break;
    }
    this.transit = this.transit.filter(t => t.v > 0);
  }
}
