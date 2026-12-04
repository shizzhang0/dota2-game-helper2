#!/usr/bin/env python3
"""直接问游戏的迷雾"这一点看不看得见"，拿来对标敌方眼位的视野模型（ui/js/wardvision.js，见 docs/design/wards.md）。

模型自己算普通视野：距离、地面高度、视线上有没有树。树到底挡多大、坡上怎么算，它是按猜的；
2026-12-04 9116384688 第一次误删活眼，多半就是眼旁边那棵树挡住了、模型没算到。
这里借 Dota 2 Workshop Tools（同 map_dump.py）：用正式地图跑一个自定义游戏，
在指定位置放视野源（AddFOWViewer，受树和地形阻挡；或者放一个真单位），逐格问 IsLocationVisible，打到控制台日志里。
Lua 那半在 tools/vision_probe/addon/，探测点在下面的 SETS（按轮分）。

用法：
    python tools/vision_probe.py install [--set r2]   # 把 addon 拷进 Dota 目录（顺带生成探测点列表），打印接下来怎么跑
    （在 Workshop Tools 里跑完）
    python tools/vision_probe.py parse [--set r2]     # 读 game/dota/console.log，写 devdata/vision_probe_<set>.json 和每个探测一张图

探测分轮（--set，默认最新一轮）：
    r1  2026-12-04 第一轮：9116384688 那个眼、坡、三棵孤立的树。结论见 docs/design/wards.md
    r2  2026-12-04 第二轮：拿第一轮拟合的新模型去对录制里的敌方单位，**新模型说看得见、单位却没出现**的真实情形
        （视野源原地放、整圈逐格问），另加几处坡、几个贴着树站的视野源。没参与拟合，用来验证
每次跑都会顺带导出游戏里所有站着的树和 ent_fow_blocker_node（迷雾阻挡点），和 ui/data/map.bin 对一遍。
"""
import argparse
import json
import math
import shutil
import struct
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from sync_constants import find_dota  # noqa: E402
from map_dump import write_png, MAP_BIN  # noqa: E402

ADDON = "vision_probe"
OUT_DIR = ROOT.parent / "devdata"
UNIT = "npc_dota_creep_goodguys_melee"     # kind = unit 时放的单位，视野改成 r

# ---- 第一轮 ----
# 9116384688 误删的那个敌方真眼，和直升机看它的几个位置（GSI 录到的）
WARD = (3091, -588)
CASE = dict(cx=2850, cy=-850, half=640, step=16, r=1000, pts=[WARD])

R1 = [
    # 空旷平地（650 码内没树、同一高度）：接口能不能用、迷雾网格多细、半径边上什么样
    dict(kind="fow", vx=5660, vy=5148, r=600, cx=5660, cy=5148, half=700, step=16),
    # 直升机：15:50 在坡顶（高 225，看见了台地上的傀儡）、15:51、15:52（回放）、15:53
    dict(kind="fow", vx=2508, vy=-1290, **CASE),
    dict(kind="fow", vx=2655, vy=-1211, **CASE),
    dict(kind="fow", vx=2880, vy=-1164, **CASE),
    dict(kind="fow", vx=2794, vy=-1238, **CASE),
    # 同两个位置换成真单位，看视野源和真单位是不是一回事
    dict(kind="unit", vx=2655, vy=-1211, unit=UNIT, **CASE),
    dict(kind="unit", vx=2794, vy=-1238, unit=UNIT, **CASE),
    # 同一条坡往下走（map.bin 高度 161 / 193 / 225）：站在坡上哪里能看到上面的台地
    dict(kind="fow", vx=2336, vy=-1248, **CASE),
    dict(kind="fow", vx=2400, vy=-1248, **CASE),
    dict(kind="fow", vx=2464, vy=-1248, **CASE),
    # 从台地北边看那个眼（树在眼的东南）：照理看得见
    dict(kind="fow", vx=3000, vy=-250, **CASE),
]
# 孤立的树（330 码内没别的树、周围平地）：从正西 400 码、西南 400 码各看一次，量树挡出的影子
for tx, ty in [(5504, 3456), (3648, 256), (5248, -4096)]:
    for dx, dy in [(-400, 0), (-283, -283)]:
        R1.append(dict(kind="fow", vx=tx + dx, vy=ty + dy, r=800, cx=tx, cy=ty, half=400, step=16, pts=[(tx, ty)]))


# ---- 第二轮 ----
# 建筑自带视野（塔 1900），离得近的那边的迷雾会被它照亮。第一轮的点都离天辉建筑很远、直接用天辉；
# 第二轮有的点就在天辉塔旁边：每个探测用"离自己的塔最远"的那一边，另外放视野源之前先逐格问一遍（full_base），
# 本来就看得见的格子分析时剔掉
TOWERS = json.loads((ROOT.parent / "constants" / "towers.json").read_text(encoding="utf-8"))["towers"]


def far_team(x, y):
    """2 = 天辉，3 = 夜魇：(x, y) 离哪边的塔远用哪边"""
    d = {t: min(math.hypot(w["x"] - x, w["y"] - y) for w in TOWERS if w["team"] == t) for t in (2, 3)}
    return max(d, key=d.get)


# 第一轮得出迷雾是对齐世界原点的 64 码格，所以这轮每格只问格中心一次（step 64），能问大得多的范围
def cell_grid(vx, vy, r, half=None, **kw):
    """以视野源所在格为中心、每格中心问一次"""
    half = half or -(-r // 64) * 64
    cx, cy = vx // 64 * 64 + 32, vy // 64 * 64 + 32
    return dict(kind="fow", vx=vx, vy=vy, r=r, cx=cx, cy=cy, half=half, step=64, team=far_team(cx, cy), full_base=True, **kw)


def real(match, unit, vx, vy, r, miss, seen):
    """录制里的真实情形：视野源（我方单位）当时的位置和视野；miss = 新模型说看得见、却没出现的敌方单位位置，
    seen = 新模型说看得见、也出现了的。整圈都问，miss / seen 另外单独问"""
    return cell_grid(vx, vy, r, pts=miss + seen, note=f"{match} {unit}", miss=len(miss))


R2 = [
    # 新模型说看得见、没出现的次数最多的视野源位置（录制 + 回放对出来的，2026-12-04）
    real(9105122974, "observer_wards", -5056, 7242, 1600, miss=[(-4182, 8125), (-4146, 8167)], seen=[(-5445, 6837), (-4956, 6672)]),
    real(9111959942, "observer_wards", -3809, -5021, 1600, miss=[(-4846, -4649), (-4540, -4295), (-4794, -4048)], seen=[(-5032, -4540)]),
    real(9099796496, "hero_phantom_assassin", 4936, -6888, 1800, miss=[(4475, -8351), (4541, -8356), (4539, -8291)], seen=[]),
    real(9114461978, "hero_razor", -3984, -672, 1800, miss=[(-5061, -38), (-5035, -90), (-4982, -65)], seen=[]),
    real(9098020185, "goodguys_tower2_mid", -3008, -2744, 1900, miss=[(-1927, -2886)], seen=[(-1277, -2879), (-1808, -1465)]),
    real(9096547992, "goodguys_tower1_top", -6336, 1856, 1900, miss=[(-6511, 3552), (-5215, 1577)], seen=[]),
    real(9098020185, "observer_wards", 3698, 6512, 1600, miss=[(3295, 5333), (3462, 5851), (3478, 5815)],
         seen=[(3415, 5816), (3424, 5642), (3424, 5328), (3352, 5081)]),
    real(9099671882, "observer_wards", -1828, 144, 1600, miss=[(-1214, -1009), (-855, 988), (-464, -362)],
         seen=[(-1156, -942), (-458, -341), (-1238, -1012), (-1116, -924)]),
    real(9106516879, "observer_wards", -1216, -160, 1600, miss=[(-1675, 1101), (64, 270), (225, 84)], seen=[(27, 309)]),
    real(9113196186, "observer_wards", 5762, 1281, 1600, miss=[(6125, 1196), (6212, 1048), (6120, 1112), (6252, 1256)],
         seen=[(6226, 1117), (6212, 1053), (6123, 1232), (6131, 1208)]),
    real(9096547992, "hero_hoodwink", -5709, 4031, 1800, miss=[(-5713, 4832), (-5714, 4864), (-5760, 5368)], seen=[]),
    real(9096778683, "observer_wards", 2050, -7153, 1600, miss=[(843, -6425)], seen=[(865, -6423)]),
    real(9096778683, "observer_wards", -3223, -240, 1600, miss=[(-3606, -962), (-3573, -854), (-3844, -1510)], seen=[]),
    real(9100968770, "observer_wards", -4342, -1038, 1600, miss=[(-4096, -696), (-3844, -456)],
         seen=[(-5095, -61), (-5023, -109), (-5090, -98)]),
    real(9111959942, "hero_lion", -5700, 4684, 1800, miss=[(-4848, 3895), (-4825, 3952), (-4774, 3971)], seen=[(-4848, 4058)]),
    real(9105122974, "hero_sven", 4324, -5784, 1800, miss=[(3870, -4989), (3932, -5015), (3936, -4960)], seen=[]),
]
# 站在坡上（格高不是 128 的整数倍、3 格内上下都有平地、附近没树），全图挑分散的几处
for vx, vy in [(864, -6432), (-3360, 864), (-5472, -1568), (6240, 5664), (-4256, -3872)]:
    R2.append(cell_grid(vx, vy, 1200, note="坡"))
# 贴着树站：同一格里换两个位置（看是不是只认格中心）、树角另一侧的格子
for vx, vy in [(5445, 3395), (5500, 3452), (5520, 3470), (3590, 200), (3640, 250)]:
    R2.append(cell_grid(vx, vy, 800, note="贴树"))

SETS = {"r1": R1, "r2": R2}
LATEST = "r2"
for probes in SETS.values():
    for i, p in enumerate(probes, 1):
        p["id"] = i


def lua_list(name):
    """SETS[name] -> vprobe_list.lua"""
    rows = []
    for p in SETS[name]:
        pts = ", ".join(f"{{{x}, {y}}}" for x, y in p.get("pts", []))
        extra = (f', unit = "{p["unit"]}"' if "unit" in p else "") + (f', team = {p["team"]}' if "team" in p else "")             + (", full_base = true" if p.get("full_base") else "")
        rows.append(f'    {{ id = {p["id"]}, kind = "{p["kind"]}", vx = {p["vx"]}, vy = {p["vy"]}, r = {p["r"]}, '
                    f'cx = {p["cx"]}, cy = {p["cy"]}, half = {p["half"]}, step = {p["step"]}{extra}, pts = {{ {pts} }} }},')
    return (f'-- tools/vision_probe.py install --set {name} 生成，别手改\nreturn {{\n  set = "{name}",\n  probes = {{\n'
            + "\n".join(rows) + "\n  }\n}\n")


def install(dota, name):
    game = dota.parent                                   # .../dota 2 beta/game
    dst = game / "dota_addons" / ADDON
    # 覆盖拷贝、不先删：工具开着时会在 addon 目录里放自己的缓存，删不掉（同 map_dump.py）
    shutil.copytree(ROOT / "vision_probe" / "addon", dst, dirs_exist_ok=True)
    (dst / "scripts" / "vscripts" / "vprobe_list.lua").write_text(lua_list(name), encoding="utf-8")
    (game.parent / "content" / "dota_addons" / ADDON).mkdir(parents=True, exist_ok=True)
    probes = SETS[name]
    cells = sum((2 * p["half"] // p["step"] + 1) ** 2 for p in probes)
    print(f"已拷到 {dst}（第 {name} 轮：{len(probes)} 个探测，共问 {cells} 个点）")
    print("接下来：")
    exe = game / "bin" / "win64" / "dota2.exe"
    print("  1. 带 -condebug 启动工具（控制台才会写进 game/dota/console.log）：")
    print(f'       & "{exe}" -tools -condebug')
    print(f"     在 addon 列表里选 {ADDON}，点 Launch Tools")
    print("  2. 进去后打开控制台（vconsole2 或游戏里的 ~），输入：")
    print(f"       dota_launch_custom_game {ADDON} dota")
    secs = sum(5 if p.get("full_base") else 4 for p in probes)
    print(f"  3. 等控制台出现 VPROBE END（地图加载完后大约 {secs} 秒），退出工具")
    print(f"  4. python tools/vision_probe.py parse --set {name}")


def read_map():
    """ui/data/map.bin 里的高度和树，只给预览图用"""
    b = MAP_BIN.read_bytes()
    _sig, _ver, cell, x0, y0, w, h, _trm, _gnv, nt = struct.unpack_from("<4sHHiiHHIII", b, 0)
    heights = struct.unpack_from(f"<{w * h}h", b, 32)
    t = struct.unpack_from(f"<{2 * nt}h", b, 32 + 2 * w * h)
    trees = [(t[2 * i], t[2 * i + 1]) for i in range(nt)]
    def ground(x, y):
        c, r = int((x - x0) // cell), int((y - y0) // cell)
        return heights[r * w + c] if 0 <= c < w and 0 <= r < h else -999
    return ground, trees


def parse(dota, log, name):
    log = Path(log) if log else dota / "console.log"
    if not log.is_file():
        sys.exit(f"找不到 {log}：工具是带 -condebug 启动的吗？自定义游戏跑完了吗？")
    head, probes, cur, end, gtrees, fowb, fails = None, {}, None, False, [], [], []
    exported = False                                     # 第一轮还没导出树和迷雾阻挡点
    for line in log.read_text(encoding="utf-8", errors="replace").splitlines():
        i = line.find("VPROBE ")
        if i < 0:
            continue
        f = line[i + 7:].split()
        tag = f[0]
        if tag == "BEGIN":
            head, probes, end, gtrees, fowb, fails = f[1:], {}, False, [], [], []    # 跑过几次就以最后一次为准
            exported = False
        elif tag in ("TREES", "FOWB") and len(f) > 1 and f[1] == "导出失败":
            fails.append(" ".join(f))
        elif tag == "TREES":
            exported = True
        elif tag == "TREE":
            gtrees.append((round(float(f[1])), round(float(f[2]))))
        elif tag == "FOWB":
            fowb.append([round(float(v)) for v in f[1:]])
        elif tag == "P":
            k = ["id", "kind", "vx", "vy", "r", "cx", "cy", "half", "step"]
            cur = dict(zip(k, [int(f[1]), f[2]] + [int(v) for v in f[3:10]]))
            cur.update(team=int(f[10]) if len(f) > 10 else 2, rows={}, base_rows={}, pts=[], base=None, early=None, unit=None)
            probes[cur["id"]] = cur
        elif tag == "UNIT":
            probes[int(f[1])]["unit"] = f[2:]
        elif tag in ("BASE", "EARLY"):
            probes[int(f[1])][tag.lower()] = int(f[2])
        elif tag in ("R", "B"):
            probes[int(f[1])]["rows" if tag == "R" else "base_rows"][int(f[2])] = f[3]
        elif tag == "PT":
            probes[int(f[1])]["pts"].append([int(f[2]), int(f[3]), int(f[4])])
        elif tag == "END":
            end = True
    if head is None:
        sys.exit("日志里没有 VPROBE BEGIN")
    # 第一轮的日志没写轮次（BEGIN 只有 4 项）
    ran = head[4] if len(head) > 4 else "r1"
    if ran != name:
        sys.exit(f"日志里跑的是第 {ran} 轮，不是 {name}：加 --set {ran}，或者先 install --set {name} 再跑一次")
    print(f"第 {name} 轮。IsLocationVisible: {head[1]}，AddFOWViewer: {head[2]}，游戏阶段 {head[3]}；"
          f"探测 {len(probes)}/{head[0]} 个" + ("" if end else "（没跑完，缺 END）"))

    ground, trees = read_map()
    for msg in fails:
        print(f"  {msg}")
    if gtrees:
        # 游戏里站着的树 vs map.bin：坐标差 8 码以内算同一棵
        def unmatched(a, b):
            grid = {}
            for x, y in b:
                grid.setdefault((x // 64, y // 64), []).append((x, y))
            return [(x, y) for x, y in a
                    if not any(abs(x - u) <= 8 and abs(y - v) <= 8
                               for gx in (x // 64 - 1, x // 64, x // 64 + 1) for gy in (y // 64 - 1, y // 64, y // 64 + 1)
                               for u, v in grid.get((gx, gy), []))]
        only_game, only_map = unmatched(gtrees, trees), unmatched(trees, gtrees)
        print(f"游戏里站着的树 {len(gtrees)} 棵，map.bin {len(trees)} 棵：只在游戏里 {len(only_game)}，只在 map.bin {len(only_map)}"
              + (f"（例：游戏 {only_game[:5]}，map.bin {only_map[:5]}）" if only_game or only_map else ""))
    if exported:
        print(f"ent_fow_blocker_node {len(fowb)} 个" + (f"（例：{fowb[:3]}）" if fowb else ""))
    notes = {p["id"]: p for p in SETS[name]}
    out_dir = OUT_DIR / f"vision_probe_{name}"
    out_dir.mkdir(parents=True, exist_ok=True)
    for p in probes.values():
        n = 2 * p["half"] // p["step"] + 1
        grid = [p["rows"].get(r, "") for r in range(n)]
        bgrid = [p["base_rows"].get(r, "") for r in range(n)]
        vis = sum(row.count("1") for row in grid)
        pre = sum(row.count("1") for row in bgrid)
        missing = sum(1 for row in grid if len(row) != n)
        pts = "，".join(f"({x}, {y}) {'看得见' if v else '看不见'}" for x, y, v in p["pts"])
        note = notes.get(p["id"], {}).get("note")
        print(f"  #{p['id']:>2} {p['kind']:<4} {'天辉' if p['team'] == 2 else '夜魇'} 视野源 ({p['vx']}, {p['vy']}) "
              f"高 {ground(p['vx'], p['vy'])} 半径 {p['r']}" + (f"（{note}）" if note else "")
              + f"：放之前 {p['base']}" + (f"（逐格 {pre}）" if p["base_rows"] else "")
              + f"、0.3 秒 {p['early']}、看得见 {vis} 格"
              + (f"、缺 {missing} 行" if missing else "")
              + (f"；单位 {' '.join(p['unit'])}" if p["unit"] else "") + (f"；{pts}" if pts else ""))
        # 预览图：一格一个点放大 4 倍。看得见 = 亮，看不见按高度深浅；树 = 绿，视野源 = 红，关心的点 = 品红，
        # 放视野源之前就看得见（建筑视野）= 青
        S = 4
        tree_px = {(round((x - p["cx"] + p["half"]) / p["step"]), round((p["cy"] + p["half"] - y) / p["step"]))
                   for x, y in trees if abs(x - p["cx"]) <= p["half"] + 32 and abs(y - p["cy"]) <= p["half"] + 32}
        marks = {(round((p["vx"] - p["cx"] + p["half"]) / p["step"]), round((p["cy"] + p["half"] - p["vy"]) / p["step"])): (230, 40, 40)}
        for x, y, _v in p["pts"]:
            marks[(round((x - p["cx"] + p["half"]) / p["step"]), round((p["cy"] + p["half"] - y) / p["step"]))] = (230, 0, 230)
        def pixel(px, py, grid=grid, bgrid=bgrid, p=p, tree_px=tree_px, marks=marks, n=n):
            c, r = px // S, (n * S - 1 - py) // S        # write_png 按"py 向上"调（第 0 行在最下面），grid 第 0 行在最上面
            if (c, r) in marks:
                return marks[(c, r)]
            if r < len(bgrid) and c < len(bgrid[r]) and bgrid[r][c] == "1":
                return (60, 200, 210)
            if (c, r) in tree_px:
                return (40, 170, 40)
            z = ground(p["cx"] - p["half"] + c * p["step"], p["cy"] + p["half"] - r * p["step"])
            lit = r < len(grid) and c < len(grid[r]) and grid[r][c] == "1"
            v = max(0, min(255, 40 + z // 3))
            return (min(255, v + 120), min(255, v + 110), min(255, v + 60)) if lit else (v // 2, v // 2, v // 2 + 20)
        write_png(out_dir / f"probe{p['id']:02d}.png", n * S, n * S, pixel)
    data = OUT_DIR / f"vision_probe_{name}.json"
    data.write_text(json.dumps({"set": name, "head": head, "end": end, "probes": list(probes.values()),
                                "trees": gtrees, "fow_blockers": fowb}), encoding="utf-8")
    print(f"写了 {data} 和 {out_dir}/probeNN.png（亮 = 看得见；绿 = 树，红 = 视野源，品红 = 关心的点，青 = 放之前就看得见）")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("cmd", choices=["install", "parse"])
    ap.add_argument("--set", default=LATEST, choices=sorted(SETS), help=f"第几轮探测（默认 {LATEST}）")
    ap.add_argument("--dota", help="Dota 2 安装目录（默认自动找）")
    ap.add_argument("--log", help="parse 用：日志文件（默认 game/dota/console.log）")
    a = ap.parse_args()
    dota = find_dota(a.dota)
    if a.cmd == "install":
        install(dota, a.set)
    else:
        parse(dota, a.log, a.set)


if __name__ == "__main__":
    main()
