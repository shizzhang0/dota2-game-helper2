#!/usr/bin/env python3
"""跟随 Dota 版本更新常数表。数据源是**游戏本体自己的文件**，不联网。

做四件事：
1. 找到 Dota 安装目录，从 `pak01_dir.vpk` 里取出几份明文 KV
2. 重新生成 `constants/item_prices.json`，并打印它相对上一版的差异
3. 更新 `constants/patch.json` 的版本号，以及两份 README 顶部那枚版本徽章
4. 筛出这一版更新日志里与我们建模的机制有关的条目，供人工判断要不要动计时表
5. 看地图改没改（ui/data/map.bin 要不要重导，见 tools/map_dump.py check）

为什么不用 OpenDota、为什么只在开发机上做：见 docs/design/networth.md 的「价格源」。
VPK 格式与踩过的坑：见 docs/design/dev-tools.md 的「常数同步」。

用法：
    python tools/sync_constants.py [--dota <安装目录>] [--dry-run]
"""
import argparse
import json
import os
import re
import struct
import sys
from datetime import date
from pathlib import Path

# 输出被管道接走时（`| tail`、重定向到文件）Windows 上 stdout 不是 UTF-8，中文一打就报 UnicodeEncodeError；同 map_dump.py
for _s in (sys.stdout, sys.stderr):
    if hasattr(_s, "reconfigure"):
        _s.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parent.parent
CONSTANTS = ROOT / "constants"
READMES = [ROOT / "README.md", ROOT / "README.zh-CN.md"]

# README 顶部那枚徽章。版本号只在 patch.json 里定义，这枚徽章是它的产物——
# 所以这里按模式替换，而不是让人手动跟着改（手动跟着改 = 版本号有了第二个出处）。
#
# **不要锚定行首行尾。** 原先写的是 `^...$` + re.M，也就是要求徽章独占一行；
# 2026-09-17 把四枚徽章并成一行（居中的标题块里，各占一行会竖着排）之后，
# 它就匹配不到了——脚本会打印一行警告然后跳过，而那行警告很容易淹在输出里。
# 徽章怎么排版是 README 的事，不该决定版本号能不能被更新。
BADGE_RE = re.compile(r'!\[Dota 2: [^\]]*\]\(https://img\.shields\.io/badge/Dota%20[^)\s]*\)')


def badge(version):
    return (f"![Dota 2: {version}]"
            f"(https://img.shields.io/badge/Dota%202-{version}-C24A34.svg)")


def update_badges(version):
    """把两份 README 的徽章换成当前版本。改动过的才写盘，省得每次都让 git 看见。"""
    for p in READMES:
        text = p.read_text(encoding="utf-8")
        want = badge(version)
        new, n = BADGE_RE.subn(lambda _m: want, text, count=1)   # lambda：别让 re 解释替换串
        if n == 0:
            print(f"  !! {p.name} 里找不到版本徽章那一行，没改——检查一下是不是被编辑掉了")
            continue
        if new != text:
            p.write_text(new, encoding="utf-8", newline="")
            print(f"  {p.name} 徽章 -> {version}")

# VPK 里要取的几份文件
ITEMS = "scripts/npc/items.txt"
ABILITY_IDS = "scripts/npc/npc_ability_ids.txt"
PATCHNOTES = "resource/localization/patchnotes/patchnotes_english.txt"

# 更新日志里值得人工过一眼的关键词——**只覆盖我们真正建模的机制**。
# 命中了不一定要改，没命中基本就不用翻这一版日志了。
MECHANICS = re.compile(
    r"rune|roshan|aegis|cheese|tower|glyph|buyback|barracks|lotus|wisdom|bounty"
    r"|neutral|camp|courier|tormentor|outpost|shrine|respawn|ward",
    # 刻意不收 "stack"：技能层数、圣剑不叠加这类全会命中，而堆野相关的条目
    # 一定会提到 neutral 或 camp。噪声条目会让人下次懒得读这份清单。
    re.I,
)


def die(msg):
    print(f"错误：{msg}", file=sys.stderr)
    sys.exit(1)


# ---------------------------------------------------------------- 找 Dota

def steam_libraries():
    """Steam 的库目录。默认位置 + libraryfolders.vdf 里登记的其他盘。"""
    roots = [
        Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "Steam",
        Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Steam",
        Path.home() / ".steam" / "steam",
        Path.home() / ".local" / "share" / "Steam",
    ]
    out = []
    for r in roots:
        if r.is_dir():
            out.append(r)
        vdf = r / "steamapps" / "libraryfolders.vdf"
        if vdf.is_file():
            text = vdf.read_text(encoding="utf-8", errors="replace")
            out += [Path(p) for p in re.findall(r'"path"\s+"([^"]+)"', text)]
    return out


def find_dota(explicit=None):
    """返回 `game/dota` 目录（VPK 和 steam.inf 都在这里面）。"""
    cands = []
    if explicit:
        cands.append(Path(explicit))
    if os.environ.get("DOTA2_PATH"):
        cands.append(Path(os.environ["DOTA2_PATH"]))
    cands += [lib / "steamapps" / "common" / "dota 2 beta" for lib in steam_libraries()]

    for c in cands:
        for d in (c / "game" / "dota", c):          # 传进来的可能已经是 game/dota
            if (d / "pak01_dir.vpk").is_file():
                return d
    die("找不到 Dota 2 安装目录。用 --dota 指定，或设环境变量 DOTA2_PATH。\n"
        "      找过：" + "\n      ".join(str(c) for c in cands))


# ---------------------------------------------------------------- VPK

def vpk_read(dota_dir, wanted):
    """从 VPK 里取出 `wanted` 里的几个文件，返回 {路径: bytes}。"""
    dirpak = dota_dir / "pak01_dir.vpk"
    f = dirpak.open("rb")
    sig, ver = struct.unpack("<II", f.read(8))
    if sig != 0x55AA1234:
        die(f"{dirpak} 不是 VPK（magic {sig:#x}）")
    (tree_size,) = struct.unpack("<I", f.read(4))
    if ver == 2:
        f.read(16)          # v2 头部后面还有 16 字节，用不到
    elif ver != 1:
        die(f"不认识的 VPK 版本 {ver}")
    # 目录树之后紧跟着"内嵌在 dir 文件里"的数据区（archive == 0x7FFF 的条目，offset 从这里算起）
    data_start = f.tell() + tree_size

    def cstr():
        buf = bytearray()
        while True:
            c = f.read(1)
            if c in (b"\0", b""):
                return buf.decode("utf-8", "replace")
            buf += c

    found = {}
    while True:
        ext = cstr()
        if not ext:
            break
        while True:
            path = cstr()
            if not path:
                break
            while True:
                name = cstr()
                if not name:
                    break
                _crc, preload, archive, off, length, _term = struct.unpack("<IHHIIH", f.read(18))
                # preload 不为 0 时紧跟着内嵌数据，**必须读掉**，否则整棵树从这里错位。
                # 它也不是可以扔掉的东西：**preload 就是这个文件的开头**，取文件时要拼在前面
                # （原先读掉就丢了，眼下要的几份文件 preload 恰好都是 0，才没出事）
                pre = f.read(preload) if preload else b""
                full = f"{path}/{name}.{ext}"
                if full in wanted:
                    found[full] = (pre, archive, off, length)
    f.close()

    missing = set(wanted) - set(found)
    if missing:
        die("VPK 里找不到：" + "、".join(sorted(missing)) +
            "\n      Valve 可能改了数据格式。**不要退回网上的价格源**，先看 dota2 是不是把它编译了。")

    out = {}
    for full, (pre, archive, off, length) in found.items():
        # archive == 0x7FFF：数据不在 pak01_NNN.vpk，而在 dir 文件自己的树后面（VPK 规范）。
        # 不单独处理的话会去开一个不存在的 pak01_32767.vpk，报的是一个看不出原因的 FileNotFoundError
        if archive == 0x7FFF:
            pak, base = dirpak, data_start
        else:
            pak, base = dota_dir / f"pak01_{archive:03d}.vpk", 0
            if not pak.is_file():
                die(f"{full} 在 {pak.name} 里，但这个文件不存在——Dota 的安装可能不完整，在 Steam 里验证一下文件")
        with pak.open("rb") as a:
            a.seek(base + off)
            data = a.read(length) if length else b""
        if len(data) != length:
            die(f"{full} 应有 {length} 字节，从 {pak.name} 只读到 {len(data)}")
        out[full] = pre + data
    return out


def text(raw):
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return raw.decode("utf-16", errors="replace")
    return raw.decode("utf-8", errors="replace")


# ---------------------------------------------------------------- 价格表

def build_prices(items_txt, ids_txt):
    idmap = {k: int(v) for k, v in re.findall(r'"(item_[a-z0-9_]+)"\s+"(\d+)"', ids_txt)}
    # 物品是一级缩进的块：\t"item_xxx"\n\t{ ... \n\t}
    blocks = re.findall(r'\n\t"(item_[a-z0-9_]+)"\s*\r?\n\t\{(.*?)\r?\n\t\}', items_txt, re.S)
    if len(blocks) < 400:
        die(f"items.txt 只解析出 {len(blocks)} 个物品，格式多半变了，先去看看再说")

    prices = {}
    for name, body in blocks:
        def field(k):
            m = re.search(r'"%s"\s+"([^"]*)"' % k, body)
            return m.group(1) if m else None

        cost = field("ItemCost")
        if cost is None:
            continue
        e = {"cost": int(cost)}
        if name in idmap:
            e["id"] = idmap[name]
        # 判据是 ItemQuality，不是"有没有充能"——瓶子有充能但不是消耗品，空瓶仍值全价
        if field("ItemQuality") == "consumable":
            e["consumable"] = True
        charges = field("ItemInitialCharges")
        if charges and int(charges) > 0:
            e["charges"] = int(charges)
        # 商店库存上限（真眼 8、假眼 4……）：一次最多买这么多，净资产认"一包买了几个真眼"时用
        stock = field("ItemStockMax")
        if stock and int(stock) > 0:
            e["stockMax"] = int(stock)
        prices[name[len("item_"):]] = e
    return prices


def dump_prices(prices):
    """一行一个物品：git diff 一眼能看出哪件物品改了价。"""
    lines = [f'  {json.dumps(k)}: {json.dumps(v, separators=(", ", ": "))}'
             for k, v in sorted(prices.items())]
    return "{\n" + ",\n".join(lines) + "\n}\n"


def report_prices(old, new):
    changed = [(k, old[k]["cost"], new[k]["cost"])
               for k in set(old) & set(new) if old[k]["cost"] != new[k]["cost"]]
    added, gone = sorted(set(new) - set(old)), sorted(set(old) - set(new))

    print(f"\n价格表：{len(old)} -> {len(new)} 项")
    if not (changed or added or gone):
        print("  没有变化")
        return
    if changed:
        print(f"  改价 {len(changed)} 项：")
        for k, a, b in sorted(changed, key=lambda x: -abs(x[1] - x[2])):
            print(f"    {k:32} {a:6} -> {b:6}  ({b - a:+})")
    if added:
        print(f"  新增 {len(added)} 项：{'、'.join(added[:12])}"
              + (f" …… 等 {len(added)} 项" if len(added) > 12 else ""))
    if gone:
        print(f"  消失 {len(gone)} 项：{'、'.join(gone)}")
        print("    （消失的物品若还可能出现在别人的包里，净资产会少算——确认是真被移除了）")


# ---------------------------------------------------------------- 版本号

def patch_version(notes_txt):
    """从更新日志的键里推当前版本：DOTA_Patch_7_41e_item_heart -> 7.41e"""
    toks = set(re.findall(r'"DOTA_Patch_(\d+)_(\d+)([a-z]?)_', notes_txt))
    if not toks:
        die("更新日志里认不出版本号，patchnotes 的键名格式可能变了")
    # 按 (主, 次, 字母) 比，不按字符串——现在次版本号都两位补零，但别指望它一直是
    major, minor, letter = max(toks, key=lambda t: (int(t[0]), int(t[1]), t[2]))
    return f"{major}.{minor}{letter}"


def report_notes(notes_txt, version):
    key = "DOTA_Patch_" + version.replace(".", "_") + "_"
    rows = re.findall(r'"(%s[^"]*)"\s+"([^"]*)"' % re.escape(key), notes_txt)
    hits = [(k, v) for k, v in rows if MECHANICS.search(k) or MECHANICS.search(v)]

    print(f"\n{version} 更新日志共 {len(rows)} 条，命中我们建模的机制 {len(hits)} 条：")
    if not hits:
        print("  无 —— 这一版不必动 normal.json / turbo.json / towers.json")
        return
    for k, v in hits:
        print(f"  · {k[len(key):]}\n      {v}")
    print("\n  以上要人读一遍，决定符 / 肉山 / 塔防 / 买活这些计时常数要不要跟着改。")


def report_map(dota):
    """地图改没改：敌方眼"照到了没出现就删"用的 ui/data/map.bin 是按导出时的地图做的（tools/map_dump.py）。
    程序里不核对（2026-12-04 起），Valve 改了地图全靠这里提醒"""
    try:
        import map_dump  # 放这里：map_dump 反过来要 import 这个文件的 find_dota
        print(f"\n地图：{map_dump.check(dota)}")
    except (OSError, SystemExit) as e:
        print(f"\n地图：没比成（{e}），手动跑 python tools/map_dump.py check")


# ---------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser(description="从游戏本体的数据文件更新常数表")
    ap.add_argument("--dota", help="Dota 2 安装目录（默认自动找）")
    ap.add_argument("--dry-run", action="store_true", help="只报告差异，不写文件")
    args = ap.parse_args()

    dota = find_dota(args.dota)
    print(f"Dota 2：{dota}")

    raw = vpk_read(dota, {ITEMS, ABILITY_IDS, PATCHNOTES})
    notes_txt = text(raw[PATCHNOTES])
    version = patch_version(notes_txt)

    prices = build_prices(text(raw[ITEMS]), text(raw[ABILITY_IDS]))
    price_file = CONSTANTS / "item_prices.json"
    old = json.loads(price_file.read_text(encoding="utf-8")) if price_file.exists() else {}

    patch_file = CONSTANTS / "patch.json"
    was = json.loads(patch_file.read_text(encoding="utf-8")).get("dota") if patch_file.exists() else None
    print(f"版本：{was or '(无)'} -> {version}")

    report_prices(old, prices)
    report_notes(notes_txt, version)
    report_map(dota)

    if args.dry_run:
        print("\n--dry-run，没有写文件")
        return
    price_file.write_text(dump_prices(prices), encoding="utf-8")
    # synced 记的是"这份常数哪天从游戏文件生成的"。版本和价格都没变就保留原日期——
    # 否则每跑一次脚本都冒出一行 git 改动，看着像更新了其实什么都没更新。
    changed = was != version or old != prices
    synced = date.today().isoformat()
    if not changed and patch_file.exists():
        synced = json.loads(patch_file.read_text(encoding="utf-8")).get("synced", synced)
    patch_file.write_text(
        json.dumps({"dota": version, "synced": synced},
                   ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"\n已写入 {price_file.name}（{len(prices)} 项）和 {patch_file.name}"
          + ("" if changed else "（无变化，保留原 synced 日期）"))
    update_badges(version)
    print("接下来：看一遍上面的差异 -> 需要就改计时表 -> 提交 -> 重新构建")


if __name__ == "__main__":
    main()
