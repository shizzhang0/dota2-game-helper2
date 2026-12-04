// 拿视野探测的实测（tools/vision_probe.py parse 写的 devdata/vision_probe_<轮>.json）逐格对 ui/js/wardvision.js 的 sees()。
// 改了视野规则、重导了地图之后跑一遍：**"说看得见、游戏看不见"是误删那一侧**，应该只剩视野圈正边上的（规则本来就扣 150）。
// 见 docs/design/wards.md「视野按游戏实测重做」、dev-tools.md「视野探测」。
//
//   node tools/vision_check.mjs            # 所有轮
//   node tools/vision_check.mjs r2         # 只看某一轮

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT, VISION_MAP, WardVision } from "./verify_common.mjs";

if (!VISION_MAP) { console.log("没有地图数据（NOVISION？）"); process.exit(1); }
const wv = new WardVision(VISION_MAP);
const dir = join(ROOT, "devdata");
const want = process.argv[2];
const sets = readdirSync(dir).map(f => /^vision_probe_(\w+)\.json$/.exec(f)?.[1]).filter(s => s && (!want || s === want)).sort();
if (!sets.length) { console.log(`devdata/ 里没有 vision_probe_${want || "*"}.json：先跑 tools/vision_probe.py parse`); process.exit(1); }

let all = { cells: 0, lit: 0, fp: 0, fpEdge: 0, fn: 0 };
for (const set of sets) {
  const d = JSON.parse(readFileSync(join(dir, `vision_probe_${set}.json`), "utf8"));
  console.log(`第 ${set} 轮（${d.probes.length} 个探测）`);
  for (const p of d.probes) {
    // 每格只算一次（第一轮每 16 码问一次，一格问了 16 遍）；放视野源之前就看得见的格（建筑视野）剔掉
    const n = Math.floor(2 * p.half / p.step) + 1, cells = new Map();
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      if (p.base_rows?.[r]?.[c] === "1") continue;
      const x = p.cx - p.half + c * p.step, y = p.cy + p.half - r * p.step;
      cells.set(`${Math.floor(x / 64)},${Math.floor(y / 64)}`, { x: Math.floor(x / 64) * 64 + 32, y: Math.floor(y / 64) * 64 + 32, g: p.rows[r]?.[c] === "1" });
    }
    // 探测的半径就是视野半径；sees() 会扣 150 的余量，这里加回去，比的是同一个圈
    const u = { x: p.vx, y: p.vy, vr: p.r + 150 };
    const ox = Math.floor(p.vx / 64) * 64 + 32, oy = Math.floor(p.vy / 64) * 64 + 32;
    const s = { cells: 0, lit: 0, fp: 0, fpEdge: 0, fn: 0 };
    for (const { x, y, g } of cells.values()) {
      const m = wv.sees(u, { x, y });
      s.cells++; s.lit += g;
      if (m && !g) { s.fp++; if (Math.hypot(x - ox, y - oy) >= p.r - 0.5) s.fpEdge++; }
      if (g && !m) s.fn++;
    }
    for (const k in all) all[k] += s[k];
    console.log(`  #${String(p.id).padStart(2)} (${p.vx}, ${p.vy}) 半径 ${p.r}：游戏看得见 ${s.lit}/${s.cells} 格，` +
                `说见不见 ${s.fp}${s.fpEdge ? `（${s.fpEdge} 在圈的正边上）` : ""}，见说不见 ${s.fn}`);
  }
}
console.log(`\n合计 ${all.cells} 格（游戏看得见 ${all.lit}）：说看得见、游戏看不见 ${all.fp}（其中 ${all.fpEdge} 在视野圈正边上），` +
            `游戏看得见、说看不见 ${all.fn}`);
if (all.fp > all.fpEdge) console.log("**有圈内的格子判成看得见而游戏看不见：照这样会误删活眼**");
