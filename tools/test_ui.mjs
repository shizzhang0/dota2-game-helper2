// 前端纯逻辑单元测试（零第三方依赖，使用 Node 内置 node:test + node:assert/strict）。
// 用法：node --test tools/test_ui.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ui = (f) => import(pathToFileURL(join(ROOT, "ui", "js", f)).href);

globalThis.window = globalThis.window || {};
globalThis.fetch = async (u) => {
  const p = u instanceof URL || String(u).startsWith("file:") ? fileURLToPath(u) : join(ROOT, String(u));
  return {
    json: async () => JSON.parse(readFileSync(p, "utf8")),
    arrayBuffer: async () => {
      const b = readFileSync(p);
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
  };
};

const { CachePool } = await ui("cachepool.js");
const { MatchTracker, standardMap } = await ui("match.js");
const { computeTimers } = await ui("timers.js");
const { EventTracker } = await ui("events.js");
const { parseMap, WardVision } = await ui("wardvision.js");
const { EconTracker } = await ui("networth.js");

const NORMAL = JSON.parse(readFileSync(join(ROOT, "constants", "normal.json"), "utf8"));
const TURBO = JSON.parse(readFileSync(join(ROOT, "constants", "turbo.json"), "utf8"));
const PRICES = JSON.parse(readFileSync(join(ROOT, "constants", "item_prices.json"), "utf8"));

test("CachePool guards empty objects but overwrites empty arrays", () => {
  const pool = new CachePool();
  pool.update({ hero: { name: "npc_dota_hero_axe" }, events: [{ event_type: "x" }] });
  const st = pool.update({ hero: {}, events: [] });
  assert.equal(st.hero.name, "npc_dota_hero_axe");
  assert.deepEqual(st.events, []);
  pool.reset();
  assert.deepEqual(pool.state, {});
});

test("MatchTracker standardMap whitelist and clean isolation across match switch", () => {
  assert.equal(standardMap({ name: "start", customgamename: "" }), true);
  assert.equal(standardMap({ name: "start", customgamename: "overthrow" }), false);
  assert.equal(standardMap({ name: "hero_demo_main", customgamename: "" }), false);

  const pool = new CachePool();
  const match = new MatchTracker();
  const feed = (pkt) => {
    const nextId = pkt.map?.matchid;
    if (nextId && nextId !== match.matchid) pool.reset();
    const st = pool.update(pkt);
    return match.update(st);
  };

  // 第一局：快速模式天辉
  const a = feed({
    map: { matchid: "1001", name: "start", customgamename: "", game_state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", clock_time: 100 },
    player: { team_name: "radiant", gold_from_income: 300 },
  });
  assert.equal(a.newMatch, true);
  assert.equal(a.myTeam, 2);
  assert.equal(a.mode, "turbo");
  assert.equal(a.inMatch, true);

  // 换第二局首包：player 为空对象，不应泄漏第一局的 team/mode
  const b1 = feed({
    map: { matchid: "1002", name: "start", customgamename: "", game_state: "DOTA_GAMERULES_STATE_PRE_GAME", clock_time: 65 },
    player: {},
  });
  assert.equal(b1.newMatch, true);
  assert.equal(b1.myTeam, null);
  assert.equal(b1.mode, null);

  // 第二局第二包：正常模式夜魇
  const b2 = feed({
    map: { matchid: "1002", name: "start", customgamename: "", game_state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", clock_time: 100 },
    player: { team_name: "dire", gold_from_income: 150 },
  });
  assert.equal(b2.newMatch, false);
  assert.equal(b2.myTeam, 3);
  assert.equal(b2.mode, "normal");
});

test("computeTimers distinguishes pregame, normal vs turbo lotus, and mid rune phases", () => {
  assert.deepEqual(computeTimers(null, NORMAL), []);

  const pre = Object.fromEntries(computeTimers(-30, NORMAL).map((x) => [x.id, x]));
  assert.equal(pre.mid.kind, "bounty");
  assert.equal(pre.mid.remaining, 30);
  assert.equal(pre.mid.period, 90);
  assert.equal(pre.stack, undefined);

  const at100N = Object.fromEntries(computeTimers(100, NORMAL).map((x) => [x.id, x]));
  const at100T = Object.fromEntries(computeTimers(100, TURBO).map((x) => [x.id, x]));
  assert.equal(at100N.mid.kind, "water");
  assert.equal(at100N.lotus.remaining, 80);
  assert.equal(at100T.lotus.remaining, 80);
  assert.equal(at100T.lotus.period, 90);
  assert.equal(at100N.stack.remaining, 20);

  const at360 = Object.fromEntries(computeTimers(360, NORMAL).map((x) => [x.id, x]));
  assert.equal(at360.mid.kind, "power");
  assert.equal(at360.mid.remaining, 120);
});

test("EventTracker handles 7.42 glyph charges, null clock non-swallow, and same-tick buybacks", () => {
  const tr = new EventTracker(NORMAL);
  const bb0 = { event_type: "generic_event", data: JSON.stringify({ type: "CHAT_MESSAGE_BUYBACK", time: 500.5, playerid1: 0 }) };
  const bb5 = { event_type: "generic_event", data: JSON.stringify({ type: "CHAT_MESSAGE_BUYBACK", time: 500.5, playerid1: 5 }) };
  const glyphDire = { event_type: "generic_event", data: JSON.stringify({ type: "CHAT_MESSAGE_GLYPH_USED", time: 300.0, playerid1: 3 }) };

  // clock 为 null 时不能吞事件
  tr.update({ events: [bb0] }, {}, { clock: null, myTeam: 2 });
  assert.deepEqual(tr.buybacks({ clock: 510 }), []);

  // 同一 tick 两个不同槽位买活都要保留
  tr.update({ events: [bb0, bb5] }, {}, { clock: 500, myTeam: 2 });
  const bbs = tr.buybacks({ clock: 510 }).sort((a, b) => a.slot - b.slot);
  assert.deepEqual(bbs, [{ slot: 0, remaining: 470 }, { slot: 5, remaining: 470 }]);

  // 7.42 塔防充能：普通模式 pregame=90, firstReady=270 => 180s 首充，540s 第二次满充
  const tr2 = new EventTracker(NORMAL);
  assert.equal(tr2.enemyGlyph({ clock: 100, myTeam: 2 }).charges, 0);
  assert.equal(tr2.enemyGlyph({ clock: 100, myTeam: 2 }).ready, false);
  assert.equal(tr2.enemyGlyph({ clock: 200, myTeam: 2 }).charges, 1);
  assert.equal(tr2.enemyGlyph({ clock: 200, myTeam: 2 }).ready, true);
  assert.equal(tr2.enemyGlyph({ clock: 540, myTeam: 2 }).charges, 2);

  // 300s 敌方开一次塔防（1 -> 0），立即进入充能等待
  tr2.update({ events: [glyphDire] }, {}, { clock: 300, myTeam: 2 });
  const after = tr2.enemyGlyph({ clock: 301, myTeam: 2 });
  assert.equal(after.charges, 0);
  assert.equal(after.ready, false);
  assert.equal(after.remaining, 239);
});

test("WardVision parseMap and sees enforce height, slope, and tree occlusion rules", () => {
  const w = 16, h = 16, cell = 64, x0 = 0, y0 = 0;
  const trees = [[320, 224]]; // 挡在 (96,224) -> (544,224) 视线中间
  const buf = new ArrayBuffer(32 + 2 * w * h + 4 * trees.length);
  const dv = new DataView(buf);
  "DMAP".split("").forEach((ch, i) => dv.setUint8(i, ch.charCodeAt(0)));
  dv.setUint16(4, 1, true);
  dv.setUint16(6, cell, true);
  dv.setInt32(8, x0, true);
  dv.setInt32(12, y0, true);
  dv.setUint16(16, w, true);
  dv.setUint16(18, h, true);
  dv.setUint32(20, 0, true);
  dv.setUint32(24, 0, true);
  dv.setUint32(28, trees.length, true);
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      // r=10 为高台(+128)，r=12 为坡(+64)，其余平地(128)
      const z = r === 10 ? 256 : r === 12 ? 192 : 128;
      dv.setInt16(32 + 2 * (r * w + c), z, true);
    }
  }
  trees.forEach(([tx, ty], i) => {
    const o = 32 + 2 * w * h + 4 * i;
    dv.setInt16(o, tx, true);
    dv.setInt16(o + 2, ty, true);
  });

  const map = parseMap(buf);
  const vis = new WardVision(map);

  // 同高无遮挡可见
  assert.equal(vis.sees({ x: 96, y: 96, vr: 800 }, { x: 400, y: 96 }, 150), true);
  // 低处看不到高台
  assert.equal(vis.sees({ x: 96, y: 96, vr: 800 }, { x: 96, y: 672 }, 150), false);
  // 单位站在坡上不判定可见
  assert.equal(vis.sees({ x: 96, y: 800, vr: 800 }, { x: 200, y: 800 }, 150), false);
  // 视线中间有树挡住
  assert.equal(vis.sees({ x: 96, y: 224, vr: 800 }, { x: 544, y: 224 }, 150), false);
});

test("EconTracker scales consumables, filters ownership, and distinguishes stash sell vs courier transit", () => {
  const econ = new EconTracker();
  const baseState = (gold, items, clock) => ({
    map: { game_state: "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", clock_time: clock },
    player: {
      gold, gpm: 500, xpm: 600, team_name: "radiant", team_slot: 0, deaths: 0,
      gold_from_hero_kills: 0, gold_from_creep_kills: 0, gold_from_summon_kills: 0, gold_from_income: 0,
    },
    hero: { alive: true, xpos: 0, ypos: 0, permanent_buffs: {} },
    items,
    events: [],
    minimap: {},
  });

  const branchCost = PRICES.branches.cost;
  const tangoCost = PRICES.tango.cost;
  const tangoOne = Math.round(tangoCost * 1 / PRICES.tango.charges);

  // 消耗品按充能折价，队友买的（purchaser != 0）不计入
  const r1 = econ.update(baseState(500, {
    slot0: { name: "item_tango", charges: 1, purchaser: 0 },
    slot1: { name: "item_branches", purchaser: 1 },
    stash0: { name: "item_ogre_axe", purchaser: 0 },
  }, 10), PRICES, NORMAL, 10, 0);
  const axeCost = PRICES.ogre_axe.cost;
  assert.equal(r1.networth, 500 + tangoOne + axeCost);

  // 储藏处装备被信使取走（金币未涨）：记入在途账，净资产不掉坑
  const r2 = econ.update(baseState(500, {
    slot0: { name: "item_tango", charges: 1, purchaser: 0 },
  }, 12), PRICES, NORMAL, 12, 0);
  assert.equal(r2.networth, 500 + tangoOne + axeCost);

  // 装备送到身上：在途账冲销，不重复计价
  const r3 = econ.update(baseState(500, {
    slot0: { name: "item_tango", charges: 1, purchaser: 0 },
    slot1: { name: "item_ogre_axe", purchaser: 0 },
  }, 20), PRICES, NORMAL, 20, 0);
  assert.equal(r3.networth, 500 + tangoOne + axeCost);

  // 储藏处买入后再半价卖出：金币到账时不记在途账，不双倍计价
  const r4 = econ.update(baseState(500 - branchCost, {
    slot0: { name: "item_tango", charges: 1, purchaser: 0 },
    slot1: { name: "item_ogre_axe", purchaser: 0 },
    stash0: { name: "item_branches", purchaser: 0 },
  }, 25), PRICES, NORMAL, 25, 0);
  assert.equal(r4.networth, 500 + tangoOne + axeCost);

  const r5 = econ.update(baseState(500 - branchCost + branchCost / 2, {
    slot0: { name: "item_tango", charges: 1, purchaser: 0 },
    slot1: { name: "item_ogre_axe", purchaser: 0 },
  }, 40), PRICES, NORMAL, 40, 0);
  assert.equal(r5.networth, 500 - branchCost / 2 + tangoOne + axeCost);
});
