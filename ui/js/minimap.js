import { WardVision } from "./wardvision.js";

// minimap 段派生的状态。两个实测坑：
//   1. 双方泉水也用 minimap_ward_obs 图标绘制且贯穿全局，必须按 unitname 过滤
//   2. 数据里存在坐标 (0,0) 的幽灵条目，需丢弃
const WARD_UNITS = {
  npc_dota_observer_wards: "obs",
  npc_dota_sentry_wards: "sentry",
};

function objects(state) {
  const out = [];
  for (const o of Object.values(state.minimap || {})) {
    if (!o || typeof o !== "object") continue;
    if (o.xpos === 0 && o.ypos === 0) continue;      // 幽灵条目
    out.push(o);
  }
  return out;
}

export function parseWards(state) {
  const out = [];
  for (const o of objects(state)) {
    const kind = WARD_UNITS[o.unitname];
    if (!kind) continue;
    out.push({ key: `${o.team}|${kind}|${o.xpos}|${o.ypos}`,
               team: o.team, kind, x: o.xpos, y: o.ypos, vision: o.visionrange });
  }
  return out;
}

/** towers.json 里有、但 minimap 上已经找不到的塔 = 已被推掉 */
export function deadTowers(state, towers) {
  const alive = objects(state).filter(o => String(o.image || "").startsWith("minimap_tower"));
  // 一座塔都没有 = minimap 还没数据（换局瞬间缓存池刚重置），
  // 此时应当作"未知"而不是"全被推了"，否则地图会整片变灰
  if (alive.length === 0) return [];
  const tol = towers.tolerance;
  return towers.towers.filter(t => !alive.some(o =>
    o.team === t.team && Math.abs(o.xpos - t.x) <= tol && Math.abs(o.ypos - t.y) <= tol));
}

/** 被排的叉在图上留多久（秒）。缺键时兜 20——老用户的常数表里还没有这个键。 */
function killedShow(C) {
  const v = C && C.wardKilledShow;
  return typeof v === "number" && v > 0 ? v : 20;
}

/** 排眼的人离被排的眼最远信到多远（见 noteWardKills 第 3 条；实测最远 1372） */
const KILLER_REACH = 1500;
/** 第一次看见这个敌方眼时，旁边（PLACER_RADIUS 以内）有没有看得见的敌方英雄——有就多半是看着对面插下的，
    知道它的准确年龄。minimap 里 (0,0) 的英雄条目是幽灵，不算。现在只给对账脚本分组用（`placed`），不影响画法 */
const PLACER_RADIUS = 600;
function placerNear(w, state, myTeam) {
  if (myTeam === null) return true;          // 不知道哪边是自己，当看见插下的算
  return objects(state).some(o => o.team !== myTeam && /hero/.test(o.unitname || "") &&
                                  !(o.xpos === 0 && o.ypos === 0) &&
                                  Math.hypot(o.xpos - w.x, o.ypos - w.y) <= PLACER_RADIUS);
}

/** 刚出现的己方真眼是不是自己插的——净资产拿它扣眼架库存（networth.js 的 noteDispenser）。
 *  minimap 的眼条目只有 team、没有玩家 id，也没有"插眼"事件，只能靠位置猜。hero.xpos/ypos 与 minimap 是同一套世界坐标。
 *   · 离自己 PLACE_RADIUS 以外：不是。施法距离 500，再加一包里英雄能走的位移，取 1000
 *   · 自己还在施法距离里：算自己的。这时旁边就算站着队友也分不出来
 *   · **自己已经在施法距离以外、却有队友在施法距离以内：算队友的**（2026-12-11）。自己要插完再走开才会在 500 以外，
 *     而那个队友此刻就站在够得着的地方。9132685856（不朽尸王）16:30 马格纳斯在 292 外插了一个、自己在 711 外，
 *     眼架被错扣 50；9096778683（冰女）5:54 龙骑 222、自己 561，少 50 挂了近三分钟。
 *     二十六对自视角：我方新真眼 487 个，自己插的 137 个里 130 个出现时离自己不到 500、最远 751，这条没有误判一次；
 *     队友插在自己 1000 以内、当时眼架有估值被错扣的 5 次里修掉 2 次（另外 3 次：两次自己就在施法距离里，
 *     一次队友在 602）。净资产平均|差| 10.68 → 10.44，变好 4 段 186 秒，变差 2 段各 1 秒。
 *     二十八份回放把每个人轮流当"自己"（967 个认得出谁插的真眼，约两秒一包、人走得更远）：别人插的认成自己 686 → 322，
 *     自己插的漏认 0.5% → 3.7%；自己打时一秒一包，出现时已走出 500 的只占 5%（回放 20%）。
 *     **试过没采用**：把 1000 收到 800（只多修一次，800 是看了数据挑的，离自己插的最远那次只差 49）；
 *     只认离眼最近的人（自己插的 137 次里会漏 14 次）。见 design/networth.md「队友插在旁边的」 */
const PLACE_RADIUS = 1000;
/** 真眼、假眼、眼架的施法距离（游戏 items.txt 的 AbilityCastRange） */
const WARD_CAST_RANGE = 500;
function placedByMe(state, w, myTeam) {
  const h = state.hero;
  if (!h || typeof h.xpos !== "number" || typeof h.ypos !== "number") return false;
  const d = Math.hypot(w.x - h.xpos, w.y - h.ypos);
  if (d > PLACE_RADIUS) return false;
  if (d <= WARD_CAST_RANGE) return true;
  // 同名的是自己的幻象，不算队友
  return !objects(state).some(o => o.team === myTeam && /^npc_dota_hero_/.test(o.unitname || "") && o.unitname !== h.name &&
                                   Math.hypot(o.xpos - w.x, o.ypos - w.y) <= WARD_CAST_RANGE);
}

/** 这个敌方眼旁边有没有我方真视的来源：我方真眼（照射 1050，放宽到 1250），
    或我方英雄（粉 / 宝石，1050 再加两包之间的位移，取 1450），
    或我方放在地上的效果（`npc_dota_thinker`，1000 以内）。见 design/wards.md「死眼的尸体」。 */
const SIGHT_FROM_SENTRY = 1250, SIGHT_FROM_HERO = 1450, SIGHT_FROM_THINKER = 1000;
// 真眼刚插下时的地面视野半径，和多久之后判（见 update() 里"插眼的瞬时视野"）
const FRESH_SENTRY_SIGHT = 150, FRESH_SENTRY_SECS = 10;
function trueSightNear(w, seen, state, myTeam) {
  if (myTeam === null) return true;          // 不知道哪边是自己，宁可不判
  if (seen.some(s => s.team === myTeam && s.kind === "sentry" &&
                     Math.hypot(s.x - w.x, s.y - w.y) <= SIGHT_FROM_SENTRY)) return true;
  // 自己的英雄单独算一次（2026-10-15）：minimap 里的英雄条目有不少是 (0,0) 的幽灵，
  // 不能指望自己一定在里面；hero 段的坐标是确凿的。多认一个来源只会少判"尸体"，偏向不漏显示
  const h = state.hero;
  if (h && typeof h.xpos === "number" && typeof h.ypos === "number" &&
      Math.hypot(h.xpos - w.x, h.ypos - w.y) <= SIGHT_FROM_HERO) return true;
  // **我方放在地上的效果也算**（2026-10-21）：能照出隐身单位的不只英雄和真眼，有些物品 / 技能是往地上放一个
  // thinker（引擎在地上放的隐形占位单位，GSI 只给阵营和坐标，不说是哪个技能）。9055080104 10:44：
  // 队友宙斯远程"雷击"站在敌方真眼旁边的斯温，雷击在落点给一小会儿真视，thinker 只出现了一秒，
  // 那个活着的敌方真眼就这样被看见——附近没有我方英雄、也没有我方真眼，
  // 按"附近没有来源 = 尸体"丢掉，漏画了六分钟。八对录制里漏显示一共 3 个、809 秒，**全是这个原因**；
  // 认了之后漏显示归零，幽灵多 3 个（487 秒）
  if (objects(state).some(o => o.team === myTeam && o.unitname === "npc_dota_thinker" &&
                               Math.hypot(o.xpos - w.x, o.ypos - w.y) <= SIGHT_FROM_THINKER)) return true;
  return objects(state).some(o => o.team === myTeam && /hero/.test(o.unitname || "") &&
                                  Math.hypot(o.xpos - w.x, o.ypos - w.y) <= SIGHT_FROM_HERO);
}

export class WardTracker {
  /** map：地形高度和树（wardvision.js 的 loadVisionMap），没有就不做"照到了没出现就删"。
      地图是异步读的、可能晚于第一包到，所以调用方每包都可以重新赋 this.map，update() 里跟着换 */
  constructor(C, map = null) { this.C = C; this.map = map; this.reset(); }
  reset() {
    this.own = new Map();      // key -> {x, y, kind, firstSeen|null}
    this.enemy = new Map();    // key -> {x, y, kind, lastSeen}
    this.killed = [];          // [{x, y, kind, at}]
    this.lastClock = null;
    this.joined = false;       // 是否已处理过本局第一包
    this.newOwnSentries = 0;   // 本包新出现的己方真眼数，净资产拿它扣眼架库存
    this.seenKills = new Set();   // 排眼事件去重（同一条会在连续几包里重复出现）
    this.dewarded = new Map();    // key -> 判定被我方排掉的 clock，见 update()
    this.pendingKills = [];       // 候选不止一个、先记下来等着看的排眼事件，见 resolveKills()
    this.claimed = new Map();     // 被一条无歧义的排眼事件删掉的眼 -> 何时，见 resolveKills()
    this.freshSentries = [];      // 我方刚插下的真眼 {x, y, at}，见 update() 里"插眼的瞬时视野"
    this.allyVotes = new Map();   // "队内槽位|英雄名" -> 票数：几号玩家是哪个英雄，见 noteAllies()
    this.vision = this.map ? new WardVision(this.map) : null;   // 见 update() 末尾"照到了没出现就删"
    this.visionFor = this.map;
    this.visionDeleted = [];      // 本包被它删掉的（对账脚本统计用）
  }

  /** **几号玩家是哪个英雄**（2026-11-22）。排眼播报只给玩家编号（playerid1），小地图的英雄条目只给英雄名，
      自视角里没有现成的对应。但小地图条目按编号（o151、o152……）排，我方五个英雄的顺序就是槽位顺序、只是整体
      可能错开几位；自己的图标是 minimap_herocircle_self、自己的槽位是 player.team_slot，拿它把错位对齐。
      有人阵亡复活后条目会重编号、顺序乱一阵（逐包只有 60%~85% 排对），所以从开局起每包投一票、取票最多的：
      九对 7.42 成对录制全部推对，从 -0:59 起整局没翻过。(0,0) 的条目是幽灵（多是这局根本没有的英雄），不算 */
  noteAllies(state, info) {
    const ts = state.player?.team_slot;
    if (typeof ts !== "number" || info.myTeam === null) return;
    const heroes = Object.entries(state.minimap || {})
      .filter(([, o]) => o && o.team === info.myTeam && /^npc_dota_hero_/.test(String(o.unitname))
                         && /herocircle/.test(String(o.image)) && !(o.xpos === 0 && o.ypos === 0))
      .sort((a, b) => +a[0].replace(/\D/g, "") - +b[0].replace(/\D/g, ""));
    const uniq = [];
    for (const [, o] of heroes) if (!uniq.some(u => u.unitname === o.unitname)) uniq.push(o);
    const si = uniq.findIndex(o => o.image === "minimap_herocircle_self");
    if (uniq.length !== 5 || si < 0) return;
    uniq.forEach((o, i) => {
      const k = `${(i - si + ts + 5) % 5}|${o.unitname}`;
      this.allyVotes.set(k, (this.allyVotes.get(k) || 0) + 1);
    });
  }

  /** 排眼的那个人此刻在哪（活着、位置可信才给），给不出就 null。见 noteWardKills 第 3 条 */
  killerPos(state, info, pid) {
    const lo = info.myTeam === 2 ? 0 : 5;
    if (!(pid >= lo && pid <= lo + 4)) return null;
    let name = null, best = 0;
    for (const [k, v] of this.allyVotes) {
      const [slot, n] = k.split("|");
      if (+slot === pid - lo && v > best) { name = n; best = v; }
    }
    if (!name) return null;
    const o = Object.entries(state.minimap || {})
      .filter(([, o]) => o && o.unitname === name && o.team === info.myTeam && /herocircle/.test(String(o.image)))
      .sort((a, b) => +a[0].replace(/\D/g, "") - +b[0].replace(/\D/g, ""))[0]?.[1];
    if (!o || !(o.visionrange > 0) || (o.xpos === 0 && o.ypos === 0)) return null;   // 阵亡时视野半径是 0
    return { x: o.xpos, y: o.ypos };
  }

  /** 我方排掉敌方眼的事件 -> 把对应的记忆删掉。

      **为什么需要它**：敌方眼在我方真视之外被排掉时，我们无从得知，只能挂到名义
      寿命——那就是"幽灵眼"。而 `CHAT_MESSAGE_{OBSERVER,SENTRY}_WARD_KILLED`
      恰好只报**本方**排眼（实测：我方的眼被排时一条事件都没有），正好覆盖这种情形。

      **事件不带坐标**，只有 `playerid1`（谁排的）。所以要自己判断删哪一个：

      1. `playerid1` 必须在我方槽位内，或者是 `-1`（无主：小兵、塔这类非英雄打掉的）。
         -1 原先一律不认；2026-10-21 起认：自视角只收得到**我方打掉敌方眼**的那种
         （我方眼被对面小兵打掉的那条只在回放里有），八对录制里能对上的 3 条全对，
         照下面同样的候选规则删，幽灵少 3 个（1177 秒）、漏显示不变。
      2. 候选只取**当前仍可见**的（距上次确认 <= `wardKillConfirm`）。
         **排眼需要真视**，刚被排掉的那个此刻必然还在我们的真视里；
         几分钟前才确认过的那个不可能是它。
      3. 恰好一个就删。不止一个的，**删离排眼的人最近的那个**（2026-11-22，见 noteAllies / killerPos）；
         排眼的人阵亡了、位置不知道、或者最近的也远过 KILLER_REACH，才**先记下来等一会儿**（`resolveKills`，2026-10-21）：
         接连排掉两个的时候，两个事件来时两个候选都看得见，原先两次都判成歧义、一个都不删，
         两个各挂成七分钟的幽灵（9053873687 里两回）。

      实测（自己打的那局，12 条本方排眼事件）：只按类型分只有 7 条无歧义，
      加上第 2 条过滤之后变成 **11 条**，剩下 1 条是两个眼同时都可见——那种就留着。

      > **歧义时宁可不删。** 留幽灵最多让你多绕一次路；删错会把**活着的**眼从地图上
      > 抹掉，而你会以为那儿安全。这和敌方眼淡化那次是同一个取舍方向。

      > backlog 原先设想的是"按排眼者位置就近删"，2026-09 判成行不通："minimap 的英雄
      > 图标没有玩家槽位，自视角也拿不到队友的英雄，`playerid1` 根本落不到地图上"。
      > **2026-11-22 推翻了**：小地图里我方英雄带英雄名和坐标，槽位可以从条目顺序推出来（noteAllies）。
      > 九对成对录制里候选不止一个的 10 条，按"离排眼的人最近"删全对，幽灵 17 个 1651 秒 → 7 个 1135 秒、漏显示不变。
      > 下面原先那几句是当时的判断：
      > 而且实测"离我方英雄最近"在能定真值的样本上全错——后来发现真值本身就定不了
      > （自视角下"之后没再出现"只说明离开视野）。 */
  noteWardKills(state, info) {
    const clock = info.clock;
    if (clock === null || info.myTeam === null) return;
    const lo = info.myTeam === 2 ? 0 : 5;
    for (const e of state.events || []) {
      if (e?.event_type !== "generic_event" || typeof e.data !== "string") continue;
      let j; try { j = JSON.parse(e.data); } catch { continue; }
      const type = String(j.type || "");
      if (!type.includes("WARD_KILLED")) continue;
      const id = `${type}|${j.time}|${j.playerid1}`;
      if (this.seenKills.has(id)) continue;
      this.seenKills.add(id);
      if (!(j.playerid1 === -1 || (j.playerid1 >= lo && j.playerid1 <= lo + 4))) continue;
      const kind = type.includes("SENTRY") ? "sentry" : "obs";
      const live = [...this.enemy].filter(([, w]) =>
        w.kind === kind && clock - w.lastSeen <= this.C.wardKillConfirm);
      // **候选不止一个时，删离排眼的人最近的那个**（2026-11-22）。排眼要贴近，被排的眼离排眼的人
      // 中位 411、九成在 689 以内、最远见过 1372（九对成对录制 67 条）；超出 KILLER_REACH 就不信，照旧等着看
      let pick = live.length === 1 ? live[0] : null;
      if (live.length > 1) {
        const kp = this.killerPos(state, info, j.playerid1);
        if (kp) {
          const d = ([, w]) => Math.hypot(w.x - kp.x, w.y - kp.y);
          const near = live.reduce((a, b) => d(a) <= d(b) ? a : b);
          if (d(near) <= KILLER_REACH) pick = near;
        }
      }
      if (!pick) {
        if (live.length > 1) this.pendingKills.push({ kind, at: clock, keys: live.map(([k]) => k) });
        continue;
      }
      this.enemy.delete(pick[0]);
      this.claimed.set(pick[0], clock);
      // **必须压制一段时间**：GSI 上报有滞后（实测约 7 秒），眼死了之后还会在
      // minimap 里留一会儿。不压制的话下一包又把它加回来，而且 firstSeen 会重置成
      // 现在——等于把一个旧幽灵换成一个**满寿命**的新幽灵，比不删还糟。
      this.dewarded.set(pick[0], clock);
    }
  }

  /** 等过了 `wardKillSuppress` 再看先记下的排眼事件：同类、时间挨着（前后都在这个窗口里）的几条并成一批，
      候选合在一起，看哪些**之后再没出现过**。消失的个数**正好等于**这批事件的条数，消失的就是被排掉的；
      多了（比如我们走开、看不见了）还是分不清，照旧不删——歧义时宁可不删。
      窗口取 `wardKillSuppress`：被排掉的眼还会再报六七秒（尸体），过了这个窗口才算真的消失。 */
  resolveKills(clock) {
    const wait = this.C.wardKillSuppress;
    for (const kind of ["sentry", "obs"]) {
      const mine = this.pendingKills.filter(p => p.kind === kind).sort((a, b) => a.at - b.at);
      while (mine.length && clock - mine[0].at > wait) {
        // 从最早的一条开始，把时间挨着的连成一批；批里最后一条也过了窗口才判
        const batch = [mine.shift()];
        while (mine.length && mine[0].at - batch[batch.length - 1].at <= wait) batch.push(mine.shift());
        if (clock - batch[batch.length - 1].at <= wait) { mine.unshift(...batch); break; }
        // **已经被别的无歧义事件认领删掉的候选不算**（2026-11-04）。9073005136 9:05 一条事件对上两个真眼、先记下；
        // 9:09 第二条事件来时只剩其中一个可见，当场删了它。9:21 判这一批时两个都"消失了"，一条事件对两个，
        // 个数对不上、一个都没删，剩下那个挂成 399 秒的幽灵。扣掉被认领的，就是一条事件对一个。
        // 只认这一批时间附近的认领：眼按坐标认，以后同一个点再插的新眼不该受影响。
        // 二十一对自视角：两局幽灵变少（9073005136 494 → 95 秒、9053873687 1859 → 1664 秒），漏显示、叉都不变
        const taken = (k) => this.claimed.has(k) && this.claimed.get(k) >= batch[0].at - wait;
        const keys = new Set(batch.flatMap(p => p.keys).filter(k => !taken(k)));
        const last = batch[batch.length - 1].at;
        // **"消失"按判定时往回看，对不上而又有候选刚被看见就再等等**（2026-11-12）。原先是"最后一条事件后 wait/2
        // 内再没出现"，被排的眼的尸体晚几秒闪一下就算没消失：9085530914（宙斯）18:12/18:22/18:23 三条事件、
        // 三个真眼都被排了，其中一个 18:23 被排、18:30~18:31 尸体又闪了一下，比 18:30.5 晚半秒，于是三条对两个、
        // 一个都没删，挂成三个幽灵共 916 秒。现在判定时 wait/2 内没再看见才算消失；个数对不上、又有候选刚被看见，
        // 就推迟（最多到最后一条事件后 2×wait）等它稳定。只在对不上时推迟：一个活眼一直看得见时不该拖着别的删除。
        // 十六对自视角：只有这局变了（幽灵 954 → 38 秒），漏显示、叉都不变
        const gone = [...keys].filter(k => !this.enemy.has(k) || clock - this.enemy.get(k).lastSeen >= wait / 2);
        const recent = [...keys].some(k => this.enemy.has(k) && clock - this.enemy.get(k).lastSeen < wait / 2);
        if (gone.length !== batch.length && recent && clock - last <= wait * 2) { mine.unshift(...batch); break; }
        if (gone.length === batch.length) {
          for (const k of gone) { this.enemy.delete(k); this.dewarded.set(k, clock); }
        }
        this.pendingKills = this.pendingKills.filter(p => !batch.includes(p));
      }
    }
  }

  update(state, info) {
    const clock = info.clock;
    this.newOwnSentries = 0;
    this.visionDeleted = [];
    if (this.map !== this.visionFor) {
      this.vision = this.map ? new WardVision(this.map) : null;
      this.visionFor = this.map;
    }
    if (clock === null) return;
    // 时钟倒流 = 换局/重开，旧状态作废（号角前 clock 本就不单调）
    if (this.lastClock !== null && clock < this.lastClock - 5) this.reset();
    this.lastClock = clock;

    // 先处理排眼事件，再刷新记忆：候选集要反映"这一包刷新之前"的状态，
    // 和验证时量的是同一个口径。
    this.noteAllies(state, info);
    this.noteWardKills(state, info);
    this.resolveKills(clock);
    for (const [k, at] of [...this.dewarded]) {
      if (clock - at > this.C.wardKillSuppress) this.dewarded.delete(k);
    }

    const seen = parseWards(state);
    const seenKeys = new Set(seen.map(w => w.key));

    for (const w of seen) {
      if (info.myTeam !== null && w.team === info.myTeam) {
        if (!this.own.has(w.key)) {
          // 本局第一包里就存在的眼，插放时间未知，倒计时显示为未知
          this.own.set(w.key, { x: w.x, y: w.y, kind: w.kind,
                                firstSeen: this.joined ? clock : null });
          // 刚插下的己方真眼，且**看位置是自己插的**——净资产拿它扣眼架库存。判法见 placedByMe，
          // 来历见 design/networth.md 的眼架一节
          if (this.joined && w.kind === "sentry" && placedByMe(state, w, info.myTeam)) this.newOwnSentries++;
          if (this.joined && w.kind === "sentry") this.freshSentries.push({ x: w.x, y: w.y, at: clock });
        }
      } else {
        // 刚判定被我方排掉的，压制期内不再加回来（GSI 滞后，见 noteWardKills）
        if (this.dewarded.has(w.key)) continue;
        // **视野为 0 的假眼是尸体**（2026-10-11）。眼死了（到期或被排）之后 GSI 还会把它报 6~7 秒，
        // 这几秒里它对我们可见，假眼的 visionrange 从 1600 变成 0。原先把这种"临终才第一次看见"的
        // 当成新眼，按"第一次看见 + 寿命"又挂了 6 分钟——三局自视角录制里一共 6 个，
        // 是用户报"敌方眼位对不上"的主要来源。见 design/wards.md「死眼的尸体」。
        // 真眼活着时 visionrange 本来就是 0，分不出来，只能管假眼。
        if (w.kind === "obs" && w.vision === 0) {
          this.enemy.delete(w.key);
          this.dewarded.set(w.key, clock);
          continue;
        }
        // 真眼的尸体靠"旁边有没有真视的来源"认：真眼本身隐身，要看见它，附近得有我方真眼
        // 或者带粉 / 宝石的我方英雄（半径都在 1050 以内）。**第一次看见**时两样都离得很远，
        // 看见的只能是尸体。9029221681 里两个挂了 7 分钟的幽灵，离最近的我方真眼和英雄都有一万多；
        // 同局所有真看见的真眼旁边都有来源。只在第一次看见时判，已经在记的不动。
        if (w.kind === "sentry" && !this.enemy.has(w.key) && !trueSightNear(w, seen, state, info.myTeam)) {
          this.dewarded.set(w.key, clock);
          continue;
        }
        const was = this.enemy.get(w.key);
        // firstSeen 要留住：眼**不可能活过"第一次看见 + 寿命"**——我们第一次看见它时
        // 它已经活着了，所以这是个物理上界，用它剪枝不会漏报。
        //
        // **但眼位是会重复使用的**，而 key 只认坐标。同一个点被重新插眼时还是同一个 key，
        // firstSeen 若停在上一个眼那里，就会把新眼提前剪掉——实测每局漏报十来秒。
        // 判据：**过了物理上界还能看见它，那它必然是新插的**，重置即可。
        //
        // **"过了"要留出 wardKillSuppress 的余量**（2026-10-21）。眼到寿命那一刻前后还会被看见：
        // 两边时钟差一两秒，死了之后 GSI 还要再报几秒。不留余量的话，一个**到期的**真眼在最后几秒
        // 被看见，就被当成新插的、firstSeen 重置成现在，换来一个挂满七分钟的幽灵。
        // 9046032624：7:58 插、15:03 到期，我们 7:58 和 14:56~14:59 各看见一次，14:59 离第一次看见 421 秒，
        // 被重置。余量内看见的仍当同一个眼：它本来就快到期了，不再被看见时按物理上界马上删掉。
        const life = w.kind === "sentry" ? this.C.wardSentryDuration : this.C.wardObserverDuration;
        const stale = was && clock - was.firstSeen > life + this.C.wardKillSuppress;
        const fresh = !was || stale;
        this.enemy.set(w.key, { x: w.x, y: w.y, kind: w.kind, lastSeen: clock,
                                firstSeen: fresh ? clock : was.firstSeen,
                                // 第一次看见时就定下来，之后不改（见 placerNear）。现在只给对账脚本分组统计用
                                placed: fresh ? placerNear(w, state, info.myTeam) : was.placed });
      }
    }
    this.joined = true;

    // **插眼的瞬时视野**（2026-11-06）。真眼刚插下有 12 秒、半径 150 的地面视野，加上它自己的真视——
    // 这 12 秒里 150 以内要是有敌方眼，**一定看得见**。所以插下后这段时间里一次都没出现的、记着的敌方眼，
    // 就是已经没了。和下面"在真视里消失不算没了"不矛盾：那条缺的是视野，这里视野是插眼本身给的。
    // 9077055291（潮汐）：敌方假眼 13:02 到期时我方那片没有视野，我们按寿命画到 17:32；13:27 我方在它旁边
    // 17 处插了真眼、它没出现——现在 13:37 就删。十三对自视角：删 2 次都对（另一次 9052676196 30:58），
    // 反过来插眼时 150 以内的活眼 2 个都在 12 秒里被看见；漏显示、叉不变，幽灵 −252 秒。
    // 等 10 秒再判：12 秒的视野扣掉 GSI 的上报延迟
    //
    // **150 以内也要按实测的视野规则照得到才删**（2026-12-09）。这条规则比视野实测（12-04，wardvision.js）早一个月，
    // 只量真实距离。按实测，迷雾是 64 码一格、从格中心量到格中心，高处和树后面照不到——真实距离 91~150 的眼，
    // 所在的格可能在 150 的圈外；眼在高一层的台子上、或者中间隔着树，也照不出来。那几种"没出现"说明不了它没了。
    // 距离条件照留，再加 sees()（真眼不会动，半径不扣余量），所以只会比原来删得少。地图没读到时照旧只按距离判
    for (const f of this.freshSentries) {
      if (clock - f.at < FRESH_SENTRY_SECS) continue;
      for (const [key, w] of [...this.enemy]) {
        if (w.lastSeen >= f.at || Math.hypot(w.x - f.x, w.y - f.y) > FRESH_SENTRY_SIGHT) continue;
        if (this.vision && !this.vision.sees({ x: f.x, y: f.y, vr: FRESH_SENTRY_SIGHT }, w, 0)) continue;
        this.enemy.delete(key);
        this.dewarded.set(key, clock);
      }
    }
    this.freshSentries = this.freshSentries.filter(f => clock - f.at < FRESH_SENTRY_SECS);

    // 我方眼消失：倒计时还没走完就是被排
    for (const [key, w] of [...this.own]) {
      if (seenKeys.has(key)) continue;
      const rem = this.remaining(w, clock);
      if (rem !== null && rem > this.C.wardKilledGrace) {
        this.killed.push({ x: w.x, y: w.y, kind: w.kind, at: clock });
      }
      this.own.delete(key);
    }
    // 被排的叉保留多久。**原先写死 3 秒，太短了**——那时面板要按住 Alt 才出现，
    // 3 秒意味着那一眼没正好按下去就彻底错过。走常数表（现在 45 秒）。
    this.killed = this.killed.filter(k => clock - k.at < killedShow(this.C));

    for (const [key, w] of [...this.enemy]) {
      // 本包还看得见的不动
      if (seenKeys.has(key)) continue;
      // **从数据里消失不说明它没了，一律按寿命兜底保留**（2026-10-16）。
      //
      // 原先有一条"消失的那一刻仍在我方真眼的真视范围里 = 真没了，立刻删"（covered()）。
      // 端到端对账（tools/verify_wards.mjs，三局自己视角 + 回放）推翻了它：**真视只让隐身的东西现形，
      // 前提是那里有普通视野**——我方英雄一走，真视底下照样看不见。三局里它删掉 6 个还活着的眼
      // （漏显示合计约 1289 秒，三个是敌方插在我方真眼旁边 33~378 的），只帮着及时删掉 4 个真没了的。
      // 去掉之后漏显示归零，幽灵多 4 个（按"多久没看见"淡化，见 wards.md）。
      // 被我方排掉的照样立刻删：那条走排眼事件（noteWardKills），不靠这里。
      //
      // 按该类型的寿命兜底。必须按类型分——原先真假眼都用一个 366，敌方真眼（426）会在还活着时就被抹掉。
      const memory = w.kind === "sentry" ? this.C.wardSentryDuration
                                         : this.C.wardObserverDuration;
      // 两个上界取紧的那个：从最后一次看见起算的兜底，以及"第一次看见 + 寿命"这个
      // 物理上界。后者是新加的——原先只按 lastSeen 算，一个被反复看见的眼会被
      // 一直往后顺延，实测能挂到五分钟。用 firstSeen 剪枝不会漏报（见上）。
      if (clock - w.lastSeen > memory || clock - (w.firstSeen ?? w.lastSeen) > memory) {
        this.enemy.delete(key);
        // **到期删掉的也要压制**（2026-10-21），和被排掉的一样：眼死了 GSI 还要再报六七秒（尸体），
        // 不压制的话下一包它又被当成"第一次看见"加回来，firstSeen 是现在——又挂满一整个寿命。
        // 两局对账（9052676196、9053873687）的 20 个幽灵里大半是这样来的，每个都挂七分钟左右
        this.dewarded.set(key, clock);
      }
    }

    // **照到了没出现就删**（2026-11-26）：上面"消失不说明没了"的例外——那个点此刻真视和普通视野都照得到、
    // 它却连着十几秒没出现（候选 2 秒 + 确认 15 秒），就是真没了。视野按地形高度和树算，见 wardvision.js。
    // 不进 dewarded：删的前提是它没在报；要是之后又被看见，说明它还活着（判错了），应当马上画回来
    if (this.vision) {
      for (const e of this.vision.update(state, info, this.enemy)) {
        this.enemy.delete(e.key);
        this.visionDeleted.push({ ...e, at: clock });
      }
    }
  }

  remaining(w, clock) {
    if (w.firstSeen === null) return null;
    const life = w.kind === "sentry" ? this.C.wardSentryDuration : this.C.wardObserverDuration;
    return Math.max(0, Math.ceil(w.firstSeen + life - clock));
  }

  list(info) {
    const clock = info.clock ?? 0;
    return {
      own: [...this.own.values()].map(w => ({ x: w.x, y: w.y, kind: w.kind,
                                              remaining: this.remaining(w, clock) })),
      // **敌方眼不再淡化，一律实心**（2026-11-21，用户定：实战里淡化很不明显）。画不画、什么时候删都不变，
      // 只是不再给"这条线索有多新"。
      // 11-23 ~ 12-01 这里还给过 unsure（没看见插眼，渲染层外面套虚线圈），用户定去掉了：
      // 见 design/wards.md「去掉虚线圈」。
      enemy: [...this.enemy.values()].map(w => ({
        x: w.x, y: w.y, kind: w.kind,
        // visible：这一包里还看得见它。GSI 的 minimap 只推我方此刻看得见的敌方单位，
        // 所以"本包有它" = 有视野 = 原生小地图正画着它，渲染层据此不重复画（见 wardmap.js）
        visible: w.lastSeen === clock,
      })),
      // 叉在 wardKilledShow 秒内一直实心，到点消失（2026-11-21 起不再淡出，同敌方眼）
      killed: this.killed.map(k => ({ ...k })),
    };
  }
}
