#!/usr/bin/env python3
"""回放服务器：静态服务 ui/ 与 constants/，SSE 重放 dump。用法：python tools/replay.py"""
import codecs, json, os, time, mimetypes, zlib
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

ROOT = Path(__file__).resolve().parent.parent
DUMP = ROOT.parent / "dota2_gsi_dump" / "dump"
PORT = 8000


def _text_chunks(path):
    """产出解压后的文本块。

    .gz 走 zlib 增量解压而不是 gzip 模块：被强杀的录制没有结尾标记，
    gzip 模块会在收尾时抛 EOFError 并**连同已缓冲的整块一起丢掉**——
    小文件甚至一个字节都读不出来。zlib 遇到截断就停，已解出的照常给。
    """
    dec = codecs.getincrementaldecoder("utf-8")()
    if path.suffix != ".gz":
        with open(path, "rb") as fh:
            for raw in iter(lambda: fh.read(1 << 20), b""):
                yield dec.decode(raw)
        return
    z = zlib.decompressobj(31)          # 31 = 自动识别 gzip 头
    with open(path, "rb") as fh:
        for raw in iter(lambda: fh.read(1 << 20), b""):
            try:
                out = z.decompress(raw)
            except zlib.error:
                return                  # 数据坏了，前面的仍然有效
            if out:
                yield dec.decode(out)


def _packets(path):
    """逐个产出包。

    用流式 JSON 解码而不是按行切，因此**紧凑 JSONL 与 Dota 原样落盘的多行 JSON
    都能读**，不必判断格式（早期录制是后者，一包摊成几十行）。
    """
    d = json.JSONDecoder()
    buf = ""
    for chunk in _text_chunks(path):
        if not chunk:
            continue
        buf += chunk
        i = 0
        while True:
            while i < len(buf) and buf[i].isspace():
                i += 1
            if i >= len(buf):
                break
            try:
                obj, j = d.raw_decode(buf, i)
            except ValueError:
                break                   # 半个包，等下一块
            yield obj
            i = j
        buf = buf[i:]


class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/stream":
            return self.stream(parse_qs(u.query))
        rel = u.path.lstrip("/") or "index.html"
        # /dev/… 指向仓库根的 devdata/（开发页的游戏截图背景、截图用的录像切片），**不放在 ui/ 里**：
        # tauri.conf.json 的 frontendDist 是整个 ui/，gitignore 挡不住打包，放进去就会被嵌进 exe
        if rel.startswith("dev/"):
            f = ROOT / "devdata" / rel[len("dev/"):]
        elif rel.startswith("constants/"):
            f = ROOT / rel
        else:
            f = ROOT / "ui" / rel
        f = f.resolve()
        # 按路径的组成部分比，不按字符串前缀：仓库在 D:/a/repo 时，字符串前缀会把旁边的
        # D:/a/repo2/… 也当成仓库里的东西放出去
        if not (f.is_relative_to(ROOT) and f.is_file()):
            self.send_error(404); return
        self.send_response(200)
        self.send_header("Content-Type", mimetypes.guess_type(f.name)[0] or "application/octet-stream")
        self.send_header("Cache-Control", "no-store")   # 开发用：改完刷新即生效，不被浏览器缓存坑
        self.end_headers()
        self.wfile.write(f.read_bytes())

    def stream(self, q):
        name = q.get("file", ["raw_20260831_215612.jsonl"])[0]
        # 只允许纯文件名，杜绝 ../ 或绝对路径穿越读取本机任意文件（与 do_GET 保持一致）
        if not name or name in (".", "..") or Path(name).name != name or "/" in name or "\\" in name:
            self.send_error(400, "invalid file name"); return
        # speed=0（或负数、写错）下面会除零 / 睡负数秒，直接拒掉
        try:
            speed = float(q.get("speed", ["8"])[0])
        except ValueError:
            speed = 0
        if not speed > 0:
            self.send_error(400, "speed must be > 0"); return
        bases = [DUMP]
        appdata = os.environ.get("APPDATA", "")
        if appdata:
            bases.append(Path(appdata) / "dev.dota2helper2.app" / "records")
        path = None
        for base in bases:
            cand = (base / name).resolve()
            if cand.is_relative_to(base.resolve()) and cand.is_file():
                path = cand
                break
        if path is None:
            self.send_error(404, f"no dump {name}"); return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        prev_ts = None
        try:
            for obj in _packets(path):
                line = json.dumps(obj, ensure_ascii=False)
                ts = (obj.get("provider") or {}).get("timestamp")
                delay = 0.3 if (ts is None or prev_ts is None) else max(0.0, min(ts - prev_ts, 2.0))
                prev_ts = ts if ts is not None else prev_ts
                time.sleep(delay / speed)
                self.wfile.write(f"data: {line}\n\n".encode("utf-8"))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            pass


if __name__ == "__main__":
    print(f"http://127.0.0.1:{PORT}  (stream: /stream?file=...&speed=8)")
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
