// 新录制先筛一遍：只有自己打的那份、还没有回放时，看哪几局值得去下回放。
//
//   node tools/new_games.mjs                     # 所有"有自己打的、还没有回放"的对局
//   node tools/new_games.mjs 9132685856 ...      # 只看这几局（有没有回放都看）
//
// 回放要去客户端下载、再从头 2 倍速放一遍，不是每局都值得（design/dev-tools.md「新录制先筛一遍」）。按三条挑：
//   1. "照到了没出现就删"真删了眼——删对删错只有回放能定，是那条规则唯一的风险
//   2. 买了宝石——宝石给真视的那条路几乎没有样本
//   3. 自己觉得小地图 / 净资产哪里不对——这条脚本判断不了
// 前两条从自己那份录制里数出来，给出"要不要看"。另外列几样只供参考的：确认期拦下了几次、
// 净资产"说不清去向的支出"各挂了多久、TP 到手退真眼几次、分项进账字段齐不齐、价格表里没有的物品
// （后两样是 Dota 更新之后先要看的）。
//
// **没有回放就没有标准答案**：这里的数只说明"触发了什么"，不说明对不对。
// 和对账脚本一样跑的是 ui/js 下的真模块（verify_common.mjs 的 runSelf）。
//
// 不带参数时"有没有回放"只看有没有回放视角的录制，不管它完不完整；指定对局号时会把已有的回放列出来
// （多少包、录到哪、多稀）。2 倍速正常是两三秒一包；半截的、快进着录的要先删掉再重录。

import { openSync, readSync, closeSync, readdirSync } from "node:fs";
import { gunzipSync, constants as zc } from "node:zlib";
import { join } from "node:path";
import { RECORDS, readRecording, isSpectate, findRecordings, runSelf, mmss, loadPrices } from "./verify_common.mjs";

/** 判一份录制是哪种视角时只解开头这么多（压缩后的字节）。整份读要一两秒，录制目录里有几十份 */
const PEEK = 256 * 1024;
const POST_GAME = "DOTA_GAMERULES_STATE_POST_GAME";

/** 这份录制是自己打的（"self"）还是回放（"spectate"）。判法同 findRecordings：第一个带 player 的包是不是全员结构 */
function kindOf(path) {
  const probe = (pkts) => pkts.find(p => p.player && Object.keys(p.player).length);
  let first = null;
  if (path.endsWith(".gz")) {
    const fd = openSync(path, "r"), buf = Buffer.alloc(PEEK);
    const n = readSync(fd, buf, 0, PEEK, 0);
    closeSync(fd);
    try {
      const text = gunzipSync(buf.subarray(0, n), { finishFlush: zc.Z_SYNC_FLUSH }).toString("utf8");
      const pkts = [];
      for (const line of text.split("\n")) { try { pkts.push(JSON.parse(line)); } catch { /* 截断的那一行 */ } }
      first = probe(pkts);
    } catch { /* 开头解不开就整份读 */ }
  }
  first ??= probe(readRecording(path));
  return first && isSpectate(first) ? "spectate" : "self";
}

/** 录制目录里的对局：[{ id, start, self, spectate }]，按第一份录制的开始时间排 */
function listMatches() {
  const byId = new Map();
  for (const f of readdirSync(RECORDS).sort()) {
    const m = /^raw_(\d+)_m(\d+)\.jsonl(\.gz)?$/.exec(f);
    if (!m) continue;
    const e = byId.get(m[2]) || { id: m[2], start: Number(m[1]), self: 0, spectate: 0 };
    e[kindOf(join(RECORDS, f))]++;
    byId.set(m[2], e);
  }
  return [...byId.values()].sort((a, b) => a.start - b.start);
}

const prices = await loadPrices();

/** 把一局自己打的录制跑一遍，数出要看的东西 */
async function screen(self) {
  const r = { hero: null, mode: null, team: null, win: null, first: null, last: null, ended: false,
              enemy: new Map(), own: new Set(), killed: new Set(),
              confirms: [], deleted: [],
              gemAt: null, gemSpans: [],
              packets: 0, earnedKnown: 0, spends: [], refunds: [], unknown: new Set() };
  const open = new Map();          // 确认期里的：敌方眼 key -> confirms 里那条
  const spendOpen = new Map();     // 支出账里还挂着的：账目对象 -> spends 里那条
  let vision = null, guessed = [], wasPost = false;
  await runSelf(self, ({ pkt, st, info, wards, econTracker: E }) => {
    const c = info.clock;
    if (c === null) return;
    r.first ??= c; r.last = c;
    r.hero = st.hero?.name?.replace("npc_dota_hero_", "") || r.hero;
    r.mode = info.mode ?? r.mode; r.team = info.myTeam ?? r.team;
    if (pkt.map?.win_team && pkt.map.win_team !== "none") r.win = pkt.map.win_team;
    if (info.gameState === POST_GAME) r.ended = true;

    // ── 眼 ──
    for (const [k, w] of wards.enemy) {
      const id = `${k}@${w.firstSeen}`;
      if (!r.enemy.has(id)) r.enemy.set(id, { kind: w.kind, placed: w.placed });
    }
    for (const k of wards.own.keys()) r.own.add(k);
    for (const k of wards.killed) r.killed.add(`${k.x}|${k.y}|${k.at}`);

    // ── 照到了没出现就删：确认期进出、真删的 ──
    const v = wards.vision;
    if (v !== vision) { open.clear(); vision = v; }
    if (v) {
      // 先结掉出了确认期的。出来只有四种：删了；眼先没了；又看见了；15 秒后给真视的我方真眼不在了（wardvision.js 的 update）
      for (const [k, o] of [...open]) {
        if (v.pend.get(k)?.t0 === o.t0) continue;
        const w = wards.enemy.get(k);
        o.end = wards.visionDeleted.some(e => e.key === k) ? "删了"
              : !w ? "眼先没了（被排 / 到期）"
              : w.lastSeen > o.t0 ? `${Math.round(w.lastSeen - o.t0)} 秒后又看见了，还活着`
              : "给真视的我方真眼不在了（多半是被排了，之前报的是尸体）";
        open.delete(k);
      }
      for (const [k, p] of v.pend) {
        if (open.has(k)) continue;
        const w = wards.enemy.get(k);
        const o = { key: k, t0: p.t0, kind: w?.kind, x: w?.x, y: w?.y, gem: p.src.length === 0, end: null };
        open.set(k, o); r.confirms.push(o);
      }
    }
    for (const e of wards.visionDeleted) r.deleted.push({ ...e, back: null });
    // 删掉之后同一个点又报出来：多半是删错了（同一个坐标重插一个的可能很小）
    for (const d of r.deleted) {
      if (d.back !== null) continue;
      const w = wards.enemy.get(d.key);
      if (w && w.lastSeen > d.at) d.back = w.lastSeen;
    }

    // ── 宝石：只有物品栏 6 格里的给真视（同 wardvision.js） ──
    const items = st.items || {};
    if (r.gemAt === null && Object.values(items).some(x => x?.name === "item_gem")) r.gemAt = c;
    if ([0, 1, 2, 3, 4, 5].some(i => items[`slot${i}`]?.name === "item_gem")) {
      const s = r.gemSpans.at(-1);
      if (s && c - s[1] <= 3) s[1] = c; else r.gemSpans.push([c, c]);
    }
    for (const x of Object.values(items)) {
      const n = x?.name;
      if (n && n !== "empty" && !(n.replace(/^item_/, "") in prices)) r.unknown.add(n);
    }

    // ── 净资产：支出账里每一笔挂了多久、TP 到手退真眼（networth.js 的 noteSpend / update） ──
    if (!E) return;
    // 结束后定格的包 runSelf 不再调 update，不算数
    const frozen = info.gameState === POST_GAME && wasPost;
    wasPost = info.gameState === POST_GAME;
    if (!frozen) { r.packets++; if (E.earnedKnown) r.earnedKnown++; }
    for (const [t, s] of [...spendOpen]) if (!E.spend.includes(t)) { s.gone = c; spendOpen.delete(t); }
    for (const t of E.spend) {
      if (spendOpen.has(t)) continue;
      const s = { at: c, v: t.v, small: !!t.small, gone: null };
      spendOpen.set(t, s); r.spends.push(s);
    }
    // 期限内被拿掉的"按金额认进眼架的真眼"就是 TP 到手时退的（过期的只在下一次 TP 到手时顺手清掉）
    const now = E.guessedSentries || [];
    for (const g of guessed) if (!now.includes(g) && c - g.at < E.ttl) r.refunds.push({ at: c, v: g.v, guessedAt: g.at });
    guessed = now.slice();
  });
  return r;
}

const TEAM = { 2: "天辉", 3: "夜魇" }, WIN = { radiant: 2, dire: 3 };
/** 按显示宽度补空格（汉字占两格） */
const pad = (s, n) => { s = String(s); let w = 0; for (const ch of s) w += ch.charCodeAt(0) > 0x2e7f ? 2 : 1; return s + " ".repeat(Math.max(0, n - w)); };

function report(id, recs, r) {
  const result = r.win === null || r.team === null ? "" : WIN[r.win] === r.team ? "，胜" : "，负";
  console.log(`\n══ ${id}  ${r.hero ?? "?"}（${TEAM[r.team] ?? "?"}${result}）  ${r.mode === "turbo" ? "加速" : r.mode === "normal" ? "普通" : "模式没认出来"}`
            + `  ${mmss(r.first)} ~ ${mmss(r.last)}  ${r.ended ? "录到了比赛结束" : "**没录到比赛结束**"}`);
  console.log(`  自己打的 ${recs.self.map(x => `${x.file}（${x.packets.length} 包）`).join("、")}`);
  // 已有的回放能不能用：半截的（没录到比赛结束）、快进着录的（包太稀）对不了账，对账脚本又会把同一局的回放连起来用，要先删掉
  for (const x of recs.spectate) {
    const cl = x.packets.map(p => p.map?.clock_time).filter(c => typeof c === "number");
    const ended = x.packets.some(p => p.map?.game_state === POST_GAME);
    const every = cl.length > 1 ? (cl.at(-1) - cl[0]) / (cl.length - 1) : 0;
    console.log(`  已有回放 ${x.file}（${x.packets.length} 包，${mmss(cl[0])} ~ ${mmss(cl.at(-1))}，平均 ${every.toFixed(1)} 秒一包）`
              + (ended ? "" : "  **没录到比赛结束**"));
  }
  const en = [...r.enemy.values()], sen = en.filter(e => e.kind === "sentry").length;
  console.log(`  敌方眼见过 ${en.length} 个（假 ${en.length - sen} / 真 ${sen}，其中没看见插的 ${en.filter(e => e.placed === false).length}），`
            + `我方眼 ${r.own.size} 个，我方被排 ${r.killed.size} 个`);

  console.log(`  照到了没出现就删：进确认期 ${r.confirms.length} 次，删 ${r.deleted.length} 次`);
  for (const o of r.confirms) {
    console.log(`     ${mmss(o.t0)} ${o.kind === "sentry" ? "真眼" : "假眼"} (${o.x}, ${o.y})${o.gem ? " 靠宝石" : ""} → ${o.end ?? "录制结束时还在等"}`);
  }
  for (const d of r.deleted) {
    console.log(`   ★ ${mmss(d.at)} 删了${d.kind === "sentry" ? "真眼" : "假眼"} (${d.x}, ${d.y})，初见 ${mmss(d.firstSeen)}${d.unsure ? "、没看见插" : ""}；`
              + (d.back === null ? "之后没再报出来" : `**${mmss(d.back)} 同一个点又报出来了，多半删错了**`));
  }

  const spans = r.gemSpans.map(s => `${mmss(s[0])}~${mmss(s[1])}`).join("、");
  console.log(`  宝石：${r.gemAt === null ? "没有" : spans ? `在物品栏里 ${spans}` : `${mmss(r.gemAt)} 起有，但没进过物品栏 6 格（不给真视）`}`);

  if (r.packets) {
    const big = r.spends.filter(s => !s.small), small = r.spends.filter(s => s.small);
    const held = (s) => s.gone === null ? "到结束还挂着" : `${Math.round(s.gone - s.at)} 秒`;
    console.log(`  净资产：分项进账字段齐全 ${r.earnedKnown}/${r.packets} 包${r.earnedKnown < r.packets ? "（**缺了**，同包进账扣不掉）" : ""}`);
    console.log(`     说不清去向的支出：150 以上 ${big.length} 笔${big.length ? `（挂得最久 ${held(big.reduce((a, b) => (b.gone ?? Infinity) - b.at > (a.gone ?? Infinity) - a.at ? b : a))}）` : ""}，`
              + `小额 ${small.length} 笔${small.length ? "：" + small.map(s => `${mmss(s.at)} ${s.v} 挂 ${held(s)}`).join("，") : ""}`);
    console.log(`     TP 到手退真眼 ${r.refunds.length} 次${r.refunds.length ? "：" + r.refunds.map(x => `${mmss(x.at)} 退 ${x.v}（${mmss(x.guessedAt)} 认的）`).join("，") : ""}`);
  }
  if (r.unknown.size) console.log(`  **价格表里没有的物品**：${[...r.unknown].join(" ")}（先跑 tools/sync_constants.py）`);
}

/** 值不值得下回放（头注释的前两条），不值得是 null */
function why(r) {
  const out = [];
  if (r.deleted.length) out.push(`删了 ${r.deleted.length} 个眼${r.deleted.some(d => d.back !== null) ? "（有又报出来的）" : ""}`);
  if (r.gemSpans.length) out.push("带过宝石");
  return out.length ? out.join("、") : null;
}

const ids = process.argv.slice(2).filter(a => /^\d+$/.test(a));
let todo = ids;
if (!ids.length) {
  const all = listMatches();
  todo = all.filter(m => m.self && !m.spectate).map(m => m.id);
  console.log(`录制目录：${RECORDS}`);
  console.log(`${all.length} 局有录制，其中只有自己打的、还没有回放的 ${todo.length} 局${todo.length ? "" : "——没有要筛的"}`);
}

const rows = [];
for (const id of todo) {
  const recs = findRecordings(id);
  if (!recs.self.length) { console.log(`\n══ ${id}  没有自己打的录制${recs.spectate.length ? "（只有回放）" : ""}`); continue; }
  const r = await screen(recs.self);
  report(id, recs, r);
  rows.push({ id, r, paired: recs.spectate.length > 0, why: why(r) });
}

if (rows.length) {
  console.log("\n── 小结 ──");
  console.log(`${pad("对局", 12)} ${pad("英雄", 20)} ${pad("时长", 7)} ${pad("删眼", 5)} ${pad("宝石", 5)} 回放`);
  for (const { id, r, paired, why: w } of rows) {
    console.log(`${pad(id, 12)} ${pad(r.hero ?? "?", 20)} ${pad(mmss(r.last), 7)} ${pad(r.deleted.length, 5)} ${pad(r.gemSpans.length ? "有" : "-", 5)}`
              + ` ${paired ? `已经有了${w ? `（${w}，去对账）` : ""}` : w ? `值得看：${w}` : "不用看"}`);
  }
  const want = rows.filter(x => x.why && !x.paired).map(x => x.id);
  if (want.length) console.log(`\n值得看回放的：${want.join(" ")}\n  在客户端下载好之后：python tools/watch_replays.py ${want.join(" ")}`);
  else if (rows.some(x => !x.paired)) console.log("\n按「删了眼 / 带过宝石」这两条，没有哪局要看回放。");
  const check = rows.filter(x => x.why && x.paired).map(x => x.id);
  if (check.length) console.log(`\n已有回放、值得对账的：${check.map(id => `node tools/verify_wards.mjs ${id}`).join("；")}`);
  console.log("脚本判断不了的：自己觉得小地图或净资产哪里不对的局，同样值得看。");
}
