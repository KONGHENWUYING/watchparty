#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
一起看 (WatchParty) — 在线同步看电影 + 聊天
零依赖：仅用 Python 标准库（手写 WebSocket 帧）。

用法:
    python3 server.py [--port 8800] [--host 0.0.0.0]

部署到公网后把链接发给朋友即可（同一房间号）。
"""
import argparse
import base64
import hashlib
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

ROOT = os.path.dirname(os.path.abspath(__file__))
# 网页版 py 源：pysrc 的「用户添加源」目录（服务器可写目录）
try:
    import pysrc as _PYSRC_BOOT
    _PY_DIR = os.path.join(tempfile.gettempdir(), "wp_py")
    os.makedirs(_PY_DIR, exist_ok=True)
    _PYSRC_BOOT.set_dir(_PY_DIR)
except Exception:
    pass

STATIC = os.path.join(ROOT, "static")
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".jpg": "image/jpeg",
    ".webmanifest": "application/manifest+json",
}

# ---------------------------------------------------------------- MediaHub / Emby 代理
# 浏览器直接访问 MediaHub 会遇到跨域，这里由服务端代为请求（只允许 /emby/ 下的 GET）。
EMBY_BASE = os.environ.get("MEDIAHUB_BASE", "https://mediahub-sg-9jyy.onrender.com").rstrip("/")
_PROXY_CACHE = {}
_PROXY_LOCK = threading.Lock()
_PROXY_TTL = 120


def norm_emby_base(b):
    b = (b or "").strip().rstrip("/")
    if not b:
        b = EMBY_BASE
    if not (b.startswith("http://") or b.startswith("https://")):
        b = "https://" + b
    return b


def emby_proxy(base, path):
    """返回 (status, body_bytes)。只转发 /emby/ 开头的 GET 路径。"""
    base = norm_emby_base(base)
    if not path.startswith("/emby/") or any(c in path for c in ("\r", "\n", " ")):
        return 400, json.dumps({"error": "bad path"}).encode()
    key = base + "|" + path
    cacheable = "PlaybackInfo" not in path
    if cacheable:
        with _PROXY_LOCK:
            hit = _PROXY_CACHE.get(key)
            if hit and time.time() - hit[0] < _PROXY_TTL:
                return 200, hit[1]
    # 中文搜索词等非 ASCII 必须先 percent-encode（否则 urllib 报 ascii codec 错 → 502）
    _qpath = urllib.parse.quote(path, safe="/:?&=%+,;@~*()!'$#[]")
    req = urllib.request.Request(base + _qpath, headers={
        "User-Agent": "WatchParty/1.0",
        "Accept": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=55) as r:
            code = r.status
            body = r.read(6 * 1024 * 1024)
    except urllib.error.HTTPError as e:
        try:
            body = e.read()[:4000]
        except Exception:
            body = b"{}"
        return e.code, body
    except Exception as e:
        return 502, json.dumps({"error": "upstream: %s" % e}).encode()
    if code == 200 and cacheable and b'"Playable": null' in body:
        cacheable = False      # 还有没预检完的条目 → 不缓存，下次重新取（避免一直拿到「未知」状态）
    if code == 200 and cacheable:
        with _PROXY_LOCK:
            if len(_PROXY_CACHE) > 400:
                _PROXY_CACHE.clear()
            _PROXY_CACHE[key] = (time.time(), body)
    return code, body


# ---------------------------------------------------------------- 流代理（/stream）
# 浏览器不直连网盘 CDN，而是走本服务：服务端代取签名链接 + 透传 Range + 403 自动重取。
STREAM_UA = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
             "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")
_STREAM_SIGNED = {}   # item_id -> (direct_stream_url, ts)
_FFMPEG = shutil.which("ffmpeg") or ""
_MKV_MAGIC = b"\x1a\x45\xdf\xa3"      # EBML（Matroska/MKV 文件头）

def _signed_url_for(item_id, force=False):
    """取（新鲜）DirectStreamUrl；命中 90s 缓存则秒回，否则现查 PlaybackInfo。"""
    now = time.time()
    with _PROXY_LOCK:
        hit = _STREAM_SIGNED.get(item_id)
        if not force and hit and now - hit[1] < 90:
            return hit[0]
    code, body = emby_proxy("", "/emby/Items/" + urllib.parse.quote(item_id, safe="") + "/PlaybackInfo")
    url = None
    if code == 200:
        try:
            d = json.loads(body)
            ms = d.get("MediaSources") or []
            if ms and ms[0].get("DirectStreamUrl"):
                url = ms[0]["DirectStreamUrl"]
        except Exception:
            url = None
    if url:
        with _PROXY_LOCK:
            if len(_STREAM_SIGNED) > 200:
                _STREAM_SIGNED.clear()
            _STREAM_SIGNED[item_id] = (url, now)
        return url
    return (hit[0] if (not force and hit) else None)

def _rewrite_m3u8(text, base):
    out = []
    for line in text.splitlines():
        s_ = line.strip()
        if s_ and not s_.startswith("#") and (s_.startswith("http") or s_.startswith("/") or s_.endswith((".ts", ".m4s", ".m4v", ".m4a"))):
            full = s_ if s_.startswith("http") else urllib.parse.urljoin(base, s_)
            host = urllib.parse.urlparse(full).netloc
            if host.endswith("onrender.com") and host != "watchparty-jmwx.onrender.com":
                out.append("/stream?u=" + urllib.parse.quote(full, safe="") + "&c=m3u8")
            elif "watchparty" in host:
                out.append(s_)
            else:
                out.append("/stream?u=" + urllib.parse.quote(full, safe="") )
        else:
            out.append(line)
    return "\n".join(out)

def _open_upstream(url, range_hdr):
    hdrs = {"User-Agent": STREAM_UA, "Referer": EMBY_BASE + "/", "Accept": "*/*"}
    if range_hdr:
        hdrs["Range"] = range_hdr
    return urllib.request.urlopen(urllib.request.Request(url, headers=hdrs), timeout=120)

def _stream_remux(conn, url, q):
    """MKV → fMP4 分片流：ffmpeg 只换封装（视频 -c copy 不重编码，音频转 AAC）。
    浏览器 <video> 不能解 MKV 容器，换成 fMP4 后就能当普通 mp4 放（HEVC 是否可播看设备）。"""
    if not _FFMPEG:
        return False
    ss = 0.0
    try:
        ss = max(0.0, float((q.get("ss") or ["0"])[0]))
    except Exception:
        ss = 0.0
    cmd = [_FFMPEG, "-hide_banner", "-loglevel", "error", "-nostdin"]
    if ss > 0.5:
        cmd += ["-ss", "%.2f" % ss]
    cmd += ["-user_agent", STREAM_UA, "-i", url,
            "-map", "0:v:0?", "-map", "0:a:0?",
            "-c:v", "copy",
            "-c:a", "aac", "-b:a", "128k", "-ac", "2",
            "-sn", "-dn",
            "-movflags", "frag_keyframe+empty_moov+default_base_moof",
            "-f", "mp4", "pipe:1"]
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
    except Exception:
        return False
    try:
        conn.sendall(("HTTP/1.1 200 OK\r\n"
                      "Content-Type: video/mp4\r\n"
                      "Access-Control-Allow-Origin: *\r\n"
                      "Cache-Control: no-store\r\n"
                      "Transfer-Encoding: chunked\r\n"
                      "Connection: close\r\n\r\n").encode("latin-1"))
    except Exception:
        try: proc.kill()
        except Exception: pass
        return True
    try:
        while True:
            chunk = proc.stdout.read(65536)
            if not chunk:
                break
            conn.sendall(("%x\r\n" % len(chunk)).encode() + chunk + b"\r\n")
        conn.sendall(b"0\r\n\r\n")
    except Exception:
        pass
    finally:
        try: proc.kill()
        except Exception: pass
        try: proc.stdout.close()
        except Exception: pass
    return True


def stream_one(conn, path, headers):
    """GET /stream?i=<emby_id>[&c=mp4|m3u8]  或  /stream?u=<url>[&c=..]"""
    qs = path.split("?", 1)[1] if "?" in path else ""
    q = urllib.parse.parse_qs(qs)
    u = (q.get("u") or [""])[0]
    i = (q.get("i") or [""])[0]
    c = (q.get("c") or [""])[0].lower()
    rng = headers.get("range", "")

    upstream = None
    if i:
        upstream = _signed_url_for(i, force=False)
    if not upstream:
        upstream = u
    if not upstream or not (upstream.startswith("http://") or upstream.startswith("https://")):
        send_http(conn, 400, "text/plain", b"bad stream url")
        return

    resp = None
    for attempt in (1, 2):
        try:
            resp = _open_upstream(upstream, rng)
            break
        except urllib.error.HTTPError as e:
            retriable = e.code in (403, 404, 410, 500, 502, 503, 504)
            if attempt == 1 and retriable and i:
                fresh = _signed_url_for(i, force=True)   # 重新取签名
                if fresh and fresh != upstream:
                    upstream = fresh
                    continue
            try:
                body = e.read(4096)
            except Exception:
                body = b""
            send_http(conn, e.code, "application/octet-stream", body)
            return
        except Exception as e:
            send_http(conn, 502, "application/json", json.dumps({"error": "upstream: %s" % e}).encode())
            return

    base_url = resp.geturl()
    ctype = (resp.headers.get("Content-Type") or "").split(";")[0].strip()
    looks_m3u8 = ("m3u8" in c) or (base_url.endswith(".m3u8")) or (c == "m3u8") or (ctype in ("application/vnd.apple.mpegurl", "application/x-mpegurl"))
    # 内容嗅探：首字节是 #EXTM3U
    peek = b""
    if not looks_m3u8:
        first = resp.read(6)
        peek = first
        if first.startswith(b"#EXTM3U"):
            looks_m3u8 = True

    # MKV（EBML 头）→ 浏览器解不了容器；有 ffmpeg 就现场换封装成 fMP4 再给浏览器
    # raw=1 → 原生播放器（ExoPlayer）直接拿原始流，跳过转封装
    _raw = (q.get("raw") or [""])[0] == "1"
    if (not looks_m3u8) and peek[:4] == _MKV_MAGIC and _FFMPEG and not _raw:
        try: resp.close()
        except Exception: pass
        _stream_remux(conn, base_url, q)
        return

    if looks_m3u8:
        body = peek + resp.read(256 * 1024) if peek else resp.read(256 * 1024)
        text = body.decode("utf-8", "replace")
        text = _rewrite_m3u8(text, base_url)
        out = text.encode("utf-8")
        hdrs = [
            "HTTP/1.1 200 OK",
            "Content-Type: application/vnd.apple.mpegurl; charset=utf-8",
            f"Content-Length: {len(out)}",
            "Access-Control-Allow-Origin: *",
            "Cache-Control: no-store",
            "Connection: close",
        ]
        conn.sendall(("\r\n".join(hdrs) + "\r\n\r\n").encode("latin-1") + out)
        return

    # 普通媒体（mp4/webm）：透传 200/206 + Range
    status = 206 if (rng and resp.status in (206, 200)) else (resp.status if resp.status in (200, 206) else 200)
    status = 206 if resp.status == 206 else 200
    cr = resp.headers.get("Content-Range")
    cl = resp.headers.get("Content-Length")
    final_ctype = ctype if ctype.startswith("video/") or ctype.startswith("application/x-mpegurl") else "application/octet-stream"
    hdrs = [
        "HTTP/1.1 %d %s" % (status, "Partial Content" if status == 206 else "OK"),
        "Content-Type: " + final_ctype,
        "Accept-Ranges: bytes",
        "Access-Control-Allow-Origin: *",
        "Cache-Control: no-store",
    ]
    if status == 206 and cr:
        hdrs.append("Content-Range: " + cr)
    if cl and (status == 200 or cr):
        hdrs.append("Content-Length: " + cl)
    hdrs.append("Connection: close")
    conn.sendall(("\r\n".join(hdrs) + "\r\n\r\n").encode("latin-1"))
    if peek:
        try:
            conn.sendall(peek)
        except Exception:
            return
    while True:
        try:
            chunk = resp.read(256 * 1024)
        except Exception:
            break
        if not chunk:
            break
        try:
            conn.sendall(chunk)
        except Exception:
            break

# ---------------------------------------------------------------- 房间状态

LOCK = threading.RLock()
ROOMS = {}          # room_id -> Room dict
MAX_CHAT = 120
IDLE_TTL = 6 * 3600  # 空房间保留 6 小时


def new_room(rid):
    return {
        "id": rid,
        "created": time.time(),
        "video": None,          # {"url","title","kind"}
        "play": {"playing": False, "time": 0.0, "ts": time.time(), "rate": 1.0},
        "host": None,           # 房主 cid
        "control": "all",       # all | host   谁能控制播放
        "title": "",            # 房间名称（创建房间时填的）
        "pass": "",             # 房间密码（可选，6 位数字，加入时要对上）
        "members": {},          # cid -> Member
        "chat": [],             # [{"id","cid","name","color","text","ts","kind"}]
        "seq": 0,
    }


def get_room(rid):
    r = ROOMS.get(rid)
    if not r:
        r = new_room(rid)
        ROOMS[rid] = r
    return r


def expected_time(play):
    if not play["playing"]:
        return play["time"]
    return play["time"] + (time.time() - play["ts"]) * play["rate"]


def snapshot(room):
    return {
        "id": room["id"],
        "video": room["video"],
        "play": {
            "playing": room["play"]["playing"],
            "time": expected_time(room["play"]),
            "rate": room["play"]["rate"],
        },
        "host": room["host"],
        "control": room["control"],
        "title": room.get("title") or "",
        "locked": bool(room.get("pass")),
        "members": member_list(room),
        "serverNow": time.time(),
    }


def member_list(room):
    return [
        {
            "cid": m.cid,
            "name": m.name,
            "color": m.color,
            "host": m.cid == room["host"],
            "idle": bool(getattr(m, "idle", False)),
            "joined": m.joined,
        }
        for m in room["members"].values()
    ]


# ---------------------------------------------------------------- WebSocket 基础

class WSClosed(Exception):
    pass


def ws_send(conn, text):
    data = text.encode("utf-8")
    n = len(data)
    head = bytearray([0x81])
    if n < 126:
        head.append(n)
    elif n < 65536:
        head.append(126)
        head += struct.pack(">H", n)
    else:
        head.append(127)
        head += struct.pack(">Q", n)
    try:
        conn.sendall(bytes(head) + data)
    except OSError as e:
        raise WSClosed(str(e))


def ws_send_binary(conn, data):
    n = len(data)
    head = bytearray([0x82])
    if n < 126:
        head.append(n)
    elif n < 65536:
        head.append(126)
        head += struct.pack(">H", n)
    else:
        head.append(127)
        head += struct.pack(">Q", n)
    try:
        conn.sendall(bytes(head) + data)
    except OSError as e:
        raise WSClosed(str(e))


class Reader:
    """带缓冲的 socket 读取器：握手时多读到的字节（比如已到达的首个数据帧）不会丢。"""

    def __init__(self, conn, pre=b""):
        self.conn = conn
        self.buf = pre

    def read(self, n):
        while len(self.buf) < n:
            chunk = self.conn.recv(65536)
            if not chunk:
                raise WSClosed("eof")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def read_until(self, sep):
        while sep not in self.buf:
            chunk = self.conn.recv(65536)
            if not chunk:
                raise WSClosed("eof")
            self.buf += chunk
            if len(self.buf) > 65536:
                raise WSClosed("header too large")
        i = self.buf.index(sep)
        out, self.buf = self.buf[:i], self.buf[i + len(sep):]
        return out


def ws_recv(reader):
    """返回 (opcode, payload, fin)。客户端帧必须 masked。"""
    b = reader.read(2)
    fin = b[0] & 0x80
    opcode = b[0] & 0x0F
    masked = b[1] & 0x80
    ln = b[1] & 0x7F
    if ln == 126:
        ln = struct.unpack(">H", reader.read(2))[0]
    elif ln == 127:
        ln = struct.unpack(">Q", reader.read(8))[0]
    if ln > 8 * 1024 * 1024:
        raise WSClosed("frame too large")
    mask = reader.read(4) if masked else None
    payload = reader.read(ln) if ln else b""
    if mask:
        payload = bytes(payload[i] ^ mask[i & 3] for i in range(len(payload)))
    return opcode, payload, bool(fin)


# ---------------------------------------------------------------- 成员 / 广播

COLORS = ["#ff6b6b", "#ffa94d", "#ffd43b", "#69db7c", "#38d9a9", "#4dabf7",
          "#9775fa", "#f783ac", "#63e6be", "#ff922b", "#a9e34b", "#74c0fc"]


class Member:
    def __init__(self, conn, cid, name, room):
        self.conn = conn
        self.cid = cid
        self.name = name
        self.joined = time.time()
        self.last_seen = time.time()
        self.idle = False
        self.color = COLORS[abs(hash(cid)) % len(COLORS)]
        self.room = room
        self.alive = True
        self.send_lock = threading.Lock()

    def send(self, obj):
        with self.send_lock:
            ws_send(self.conn, json.dumps(obj, ensure_ascii=False))

    def as_dict(self):
        return {"cid": self.cid, "name": self.name, "color": self.color}


def broadcast(room, obj, skip=None):
    dead = []
    for m in list(room["members"].values()):
        if skip and m.cid in skip:
            continue
        try:
            m.send(obj)
        except Exception:
            dead.append(m)
    for m in dead:
        drop_member(room, m)


def drop_member(room, m):
    if m.cid in room["members"]:
        del room["members"][m.cid]
    m.alive = False
    try:
        m.conn.close()
    except Exception:
        pass
    if room["host"] == m.cid:
        # 房主走了 → 交给最早加入的人
        if room["members"]:
            oldest = min(room["members"].values(), key=lambda x: x.joined)
            room["host"] = oldest.cid
            broadcast(room, {"t": "host", "host": room["host"]})
        else:
            room["host"] = None
    broadcast(room, {"t": "members", "members": member_list(room)})


def push_chat(room, msg):
    room["chat"].append(msg)
    if len(room["chat"]) > MAX_CHAT:
        room["chat"] = room["chat"][-MAX_CHAT:]
    broadcast(room, {"t": "chat", "msg": msg})


# ---------------------------------------------------------------- 主处理

def handle_ws(conn, addr, pre=b""):
    member = None
    room = None
    reader = Reader(conn, pre)
    try:
        head = reader.read_until(b"\r\n\r\n").decode("latin-1")
        lines = head.split("\r\n")
        req = lines[0].split(" ")
        path = req[1] if len(req) > 1 else "/"
        headers = {}
        for ln in lines[1:]:
            if ":" in ln:
                k, v = ln.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        if headers.get("upgrade", "").lower() != "websocket":
            conn.sendall(b"HTTP/1.1 400 Bad Request\r\n\r\n")
            return
        key = headers.get("sec-websocket-key", "")
        acc = base64.b64encode(hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
        resp = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Accept: " + acc + "\r\n\r\n"
        )
        conn.sendall(resp.encode())

        while True:
            opcode, payload, fin = ws_recv(reader)
            if opcode == 0x8:      # close
                break
            if opcode == 0x9:      # ping
                # pong
                pong = bytearray([0x8A, len(payload)]) + payload
                with (member.send_lock if member else threading.Lock()):
                    conn.sendall(bytes(pong))
                continue
            if opcode == 0xA:      # pong
                continue
            if opcode == 0x1:      # text
                try:
                    msg = json.loads(payload.decode("utf-8"))
                except Exception:
                    continue
                if not isinstance(msg, dict):
                    continue
                t = msg.get("t")

                # ---- 加入
                if t == "join":
                    rid = str(msg.get("room") or "").strip()[:40] or "default"
                    name = str(msg.get("name") or "").strip()[:16] or "观众"
                    cid = str(msg.get("cid") or uuid.uuid4().hex[:12])[:24]
                    rtitle = str(msg.get("title") or "").strip()[:40]
                    rpass = str(msg.get("pass") or "").strip()[:12]
                    with LOCK:
                        room = get_room(rid)
                        # 房间密码（创建时可选设 6 位数字）：对不上直接拒绝
                        if room.get("pass") and rpass != room["pass"]:
                            try:
                                ws_send(conn, json.dumps({"t": "error", "code": "badpass",
                                                          "msg": "房间密码不对（需要 6 位数字密码）"}, ensure_ascii=False))
                            except Exception:
                                pass
                            continue
                        if rpass and not room.get("pass"):
                            room["pass"] = rpass
                        if rtitle and not room.get("title"):
                            room["title"] = rtitle
                        # 同名/同 cid 重连：踢掉旧连接
                        old = room["members"].get(cid)
                        if old:
                            try:
                                old.conn.close()
                            except Exception:
                                pass
                        member = Member(conn, cid, name, room)
                        room["members"][cid] = member
                        if room["host"] is None:
                            room["host"] = cid
                        if not room["video"]:
                            room["video"] = msg.get("video") if isinstance(msg.get("video"), dict) else None
                        member.send({
                            "t": "welcome",
                            "you": member.as_dict(),
                            "room": snapshot(room),
                            "chat": room["chat"][-80:],
                        })
                        broadcast(room, {"t": "members", "members": member_list(room)})
                        sysmsg = {
                            "id": uuid.uuid4().hex[:10], "cid": "system", "name": "系统",
                            "color": "#8b93a7", "kind": "system",
                            "text": f"{name} 加入了房间", "ts": time.time(),
                        }
                        push_chat(room, sysmsg)
                    continue

                if member is None or room is None:
                    continue
                member.last_seen = time.time()

                # ---- 聊天
                if t == "chat":
                    text = str(msg.get("text") or "").strip()[:600]
                    if not text:
                        continue
                    cmsg = {
                        "id": uuid.uuid4().hex[:10], "cid": member.cid,
                        "name": member.name, "color": member.color, "kind": "chat",
                        "text": text, "ts": time.time(),
                    }
                    with LOCK:
                        member.last_seen = time.time()
                        push_chat(room, cmsg)
                    continue

                # ---- 表情弹幕
                if t == "reaction":
                    emoji = str(msg.get("emoji") or "❤️")[:8]
                    with LOCK:
                        broadcast(room, {
                            "t": "reaction", "emoji": emoji,
                            "name": member.name, "x": float(msg.get("x") or 50),
                            "ts": time.time(),
                        })
                    continue

                # ---- 片源切换
                if t == "video":
                    if room["control"] == "host" and room["host"] != member.cid:
                        member.send({"t": "toast", "text": "只有房主能切换片源"})
                        continue
                    v = msg.get("video") or {}
                    url = str(v.get("url") or "").strip()[:2000]
                    if not url:
                        continue
                    video = {"url": url, "title": str(v.get("title") or "")[:120],
                             "kind": str(v.get("kind") or "auto")[:10]}
                    with LOCK:
                        room["video"] = video
                        room["play"] = {"playing": False, "time": 0.0,
                                        "ts": time.time(), "rate": 1.0}
                        broadcast(room, {"t": "video", "video": video, "by": member.name})
                        push_chat(room, {
                            "id": uuid.uuid4().hex[:10], "cid": "system", "name": "系统",
                            "color": "#8b93a7", "kind": "system",
                            "text": f"{member.name} 换片了：{video['title'] or video['url'][:60]}",
                            "ts": time.time(),
                        })
                    continue

                # ---- 播放控制（播放/暂停/跳转/倍速）
                if t == "ctl":
                    if room["control"] == "host" and room["host"] != member.cid:
                        member.send({"t": "toast", "text": "当前是「房主控制」模式"})
                        continue
                    action = str(msg.get("action") or "")
                    if action not in ("play", "pause", "seek", "rate", "sync"):
                        continue
                    now = time.time()
                    with LOCK:
                        p = room["play"]
                        if action == "play":
                            p["playing"] = True
                            p["time"] = max(0.0, float(msg.get("time") or 0))
                            p["ts"] = now
                            p["rate"] = float(msg.get("rate") or p["rate"] or 1.0)
                        elif action == "pause":
                            p["time"] = max(0.0, float(msg.get("time") or expected_time(p)))
                            p["playing"] = False
                            p["ts"] = now
                        elif action == "seek":
                            p["time"] = max(0.0, float(msg.get("time") or 0))
                            p["ts"] = now
                        elif action == "rate":
                            r = float(msg.get("rate") or 1.0)
                            p["time"] = expected_time(p)
                            p["ts"] = now
                            p["rate"] = r
                        elif action == "sync":
                            pass
                        payload = {
                            "t": "ctl", "action": action, "by": member.name, "byCid": member.cid,
                            "playing": p["playing"], "time": expected_time(p),
                            "rate": p["rate"], "ts": now,
                        }
                        broadcast(room, payload)
                    continue

                # ---- 房主设置
                if t == "room":
                    if room["host"] != member.cid:
                        continue
                    ctl = msg.get("control")
                    if ctl in ("all", "host"):
                        room["control"] = ctl
                        broadcast(room, {"t": "room", "control": ctl})
                    continue

                # ---- 改名 / 状态
                if t == "name":
                    nm = str(msg.get("name") or "").strip()[:16]
                    if nm:
                        with LOCK:
                            member.name = nm
                            broadcast(room, {"t": "members", "members": member_list(room)})
                    continue

                if t == "typing":
                    with LOCK:
                        broadcast(room, {"t": "typing", "cid": member.cid, "name": member.name,
                                         "on": bool(msg.get("on"))}, skip={member.cid})
                    continue

                if t == "ping":
                    member.send({"t": "pong", "c": msg.get("c"), "serverNow": time.time()})
                    continue
    except WSClosed:
        pass
    except Exception as e:
        if os.environ.get("WP_DEBUG"):
            import traceback
            traceback.print_exc()
        pass
    finally:
        if member is not None and room is not None:
            with LOCK:
                if room["members"].get(member.cid) is member:
                    drop_member(room, member)
                    push_chat(room, {
                        "id": uuid.uuid4().hex[:10], "cid": "system", "name": "系统",
                        "color": "#8b93a7", "kind": "system",
                        "text": f"{member.name} 离开了房间", "ts": time.time(),
                    })


# ---------------------------------------------------------------- HTTP

def http_serve(conn, path, body=b""):
    qs = ""
    if "?" in path:
        path, qs = path.split("?", 1)
    if path == "/":
        path = "/index.html"
    if path == "/room" or path.startswith("/room/"):
        path = "/index.html"
    if path == "/api/py/sources":
        try:
            import pysrc as _py
            send_http(conn, 200, "application/json; charset=utf-8", _py.sources().encode())
        except Exception as e:
            send_http(conn, 500, "application/json", json.dumps({"error": str(e)}).encode())
        return
    if path == "/api/py/call":
        try:
            q = urllib.parse.parse_qs(qs)
            fn = (q.get("fn") or [""])[0]
            args = json.loads((q.get("o") or ["[]"])[0])
            if fn not in ("home", "lst", "search", "detail", "play", "ping"):
                send_http(conn, 400, "application/json", b'{"error":"bad fn"}')
                return
            import pysrc as _py
            out = getattr(_py, fn)(*[str(a) for a in args])
            send_http(conn, 200, "application/json; charset=utf-8", out.encode())
        except Exception as e:
            send_http(conn, 500, "application/json", json.dumps({"error": str(e)[:200]}).encode())
        return
    if path == "/api/py/add" and body:
        try:
            j = json.loads(body.decode("utf-8", "replace"))
            import pysrc as _py
            out = _py.add(j.get("name") or "", j.get("code") or "")
            send_http(conn, 200, "application/json; charset=utf-8", out.encode())
        except Exception as e:
            send_http(conn, 500, "application/json", json.dumps({"ok": False, "error": str(e)[:200]}).encode())
        return
    if path == "/api/py/del":
        try:
            q = urllib.parse.parse_qs(qs)
            import pysrc as _py
            out = _py.remove((q.get("name") or [""])[0])
            send_http(conn, 200, "application/json; charset=utf-8", out.encode())
        except Exception as e:
            send_http(conn, 500, "application/json", json.dumps({"ok": False, "error": str(e)[:200]}).encode())
        return
    if path == "/api/pyfetch":
        try:
            q = urllib.parse.parse_qs(qs)
            u = (q.get("url") or [""])[0]
            if not (u.startswith("http://") or u.startswith("https://")):
                send_http(conn, 400, "text/plain", b"bad url")
                return
            rq = urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(rq, timeout=25) as r:
                txt = r.read(2 * 1024 * 1024)
            send_http(conn, 200, "text/plain; charset=utf-8", txt)
        except Exception as e:
            send_http(conn, 502, "text/plain", ("ERR " + str(e)[:150]).encode())
        return
    if path == "/api/emby-config":
        body = json.dumps({"base": EMBY_BASE}).encode()
        send_http(conn, 200, "application/json; charset=utf-8", body)
        return
    if path == "/api/emby":
        q = urllib.parse.parse_qs(qs)
        base = (q.get("base") or [""])[0]
        epath = (q.get("path") or [""])[0]
        code, body = emby_proxy(base, epath)
        send_http(conn, code, "application/json; charset=utf-8", body)
        return
    if path == "/health":
        body = json.dumps({"ok": True, "rooms": len(ROOMS),
                           "members": sum(len(r["members"]) for r in ROOMS.values())}).encode()
        send_http(conn, 200, "application/json", body)
        return
    rel = os.path.normpath(path.lstrip("/"))
    if rel.startswith(".."):
        send_http(conn, 403, "text/plain", b"forbidden")
        return
    fp = os.path.join(STATIC, rel)
    if not os.path.isfile(fp):
        send_http(conn, 404, "text/plain; charset=utf-8", "404 找不到".encode())
        return
    ext = os.path.splitext(fp)[1].lower()
    ctype = MIME.get(ext, "application/octet-stream")
    # index.html：给 app.js / style.css 自动带上 ?v=<mtime>（防 WebView/浏览器缓存旧版 JS）
    if rel == "index.html":
        try:
            txt = open(fp, "r", encoding="utf-8").read()

            def _ver(name):
                p2 = os.path.join(STATIC, name)
                try:
                    return name + "?v=" + str(int(os.path.getmtime(p2)))
                except Exception:
                    return name

            txt = txt.replace('src="app.js"', 'src="%s"' % _ver("app.js"))
            txt = txt.replace('href="style.css"', 'href="%s"' % _ver("style.css"))
            body = txt.encode("utf-8")
            hdr = ("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n"
                   "Content-Length: %d\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n" % len(body))
            conn.sendall(hdr.encode("latin-1"))
            conn.sendall(body)
            return
        except Exception:
            pass
    size = os.path.getsize(fp)
    # Range 支持（视频拖动）
    rng = None
    try:
        with open(fp, "rb") as f:
            head = f.read(1)
    except Exception:
        head = b""
    if ext in (".mp4", ".webm"):
        # 简化：只处理首字节；完整 Range 在 handle_http 里做
        pass
    with open(fp, "rb") as f:
        body = f.read()
    send_http(conn, 200, ctype, body)


def send_http(conn, status, ctype, body, extra=None):
    reason = {200: "OK", 206: "Partial Content", 404: "Not Found", 403: "Forbidden",
              400: "Bad Request", 502: "Bad Gateway", 500: "Internal Server Error"}.get(status, "OK")
    hdrs = [
        f"HTTP/1.1 {status} {reason}",
        f"Content-Type: {ctype}",
        f"Content-Length: {len(body)}",
        "Cache-Control: no-cache" if ctype.startswith("text/html") or "javascript" in ctype or "css" in ctype
        else "Cache-Control: public, max-age=3600",
        "Accept-Ranges: bytes",
        "Connection: close",
    ]
    if extra:
        hdrs += extra
    conn.sendall(("\r\n".join(hdrs) + "\r\n\r\n").encode("latin-1") + body)


def handle_conn(conn, addr):
    try:
        conn.settimeout(30)
        data = b""
        while b"\r\n\r\n" not in data:
            chunk = conn.recv(4096)
            if not chunk:
                return
            data += chunk
            if len(data) > 65536:
                return
        head = data.split(b"\r\n\r\n")[0].decode("latin-1")
        lines = head.split("\r\n")
        req = lines[0].split(" ")
        if len(req) < 2:
            return
        method, path = req[0], req[1]
        headers = {}
        for ln in lines[1:]:
            if ":" in ln:
                k, v = ln.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        if headers.get("upgrade", "").lower() == "websocket":
            conn.settimeout(None)
            handle_ws(conn, addr, data)
            return
        body = b""
        if method == "POST":
            try:
                clen = int(headers.get("content-length") or 0)
            except Exception:
                clen = 0
            body = data.split(b"\r\n\r\n", 1)[1] if b"\r\n\r\n" in data else b""
            while len(body) < clen and clen < 4 * 1024 * 1024:
                ch = conn.recv(65536)
                if not ch:
                    break
                body += ch
            body = body[:clen] if clen else body
        conn.settimeout(15)
        # 视频 Range
        clean = path.split("?")[0]
        if clean == "/stream":
            stream_one(conn, path, headers)
            return
        fp = os.path.join(STATIC, os.path.normpath(clean.lstrip("/")))
        if clean.lower().endswith((".mp4", ".webm", ".mkv")) and os.path.isfile(fp):
            serve_range(conn, fp, headers)
            return
        http_serve(conn, path, body)
    except Exception:
        pass
    finally:
        try:
            conn.close()
        except Exception:
            pass


def serve_range(conn, fp, headers):
    size = os.path.getsize(fp)
    ext = os.path.splitext(fp)[1].lower()
    ctype = MIME.get(ext, "application/octet-stream")
    rng = headers.get("range")
    if rng and rng.startswith("bytes="):
        spec = rng[6:].split(",")[0]
        a, _, b = spec.partition("-")
        try:
            start = int(a) if a else 0
            end = int(b) if b else size - 1
        except ValueError:
            start, end = 0, size - 1
        if not a and b:
            start = max(0, size - int(b))
            end = size - 1
        end = min(end, size - 1)
        if start > end or start >= size:
            send_http(conn, 416 if False else 200, ctype, b"")
            return
        length = end - start + 1
        hdrs = (
            "HTTP/1.1 206 Partial Content\r\n"
            f"Content-Type: {ctype}\r\n"
            f"Content-Range: bytes {start}-{end}/{size}\r\n"
            f"Content-Length: {length}\r\n"
            "Accept-Ranges: bytes\r\n"
            "Cache-Control: public, max-age=3600\r\n"
            "Connection: close\r\n\r\n"
        ).encode("latin-1")
        conn.sendall(hdrs)
        with open(fp, "rb") as f:
            f.seek(start)
            left = length
            while left > 0:
                chunk = f.read(min(65536, left))
                if not chunk:
                    break
                conn.sendall(chunk)
                left -= len(chunk)
    else:
        with open(fp, "rb") as f:
            body = f.read()
        send_http(conn, 200, ctype, body)


def sweeper():
    while True:
        time.sleep(600)
        now = time.time()
        with LOCK:
            for rid in list(ROOMS.keys()):
                r = ROOMS[rid]
                if not r["members"] and now - r["created"] > IDLE_TTL:
                    ROOMS.pop(rid, None)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8800")))
    ap.add_argument("--host", default="0.0.0.0")
    a = ap.parse_args()
    threading.Thread(target=sweeper, daemon=True).start()
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((a.host, a.port))
    srv.listen(128)
    print(f"一起看 WatchParty 已启动: http://{a.host}:{a.port}/  (Ctrl+C 退出)", flush=True)
    while True:
        try:
            conn, addr = srv.accept()
        except Exception:
            continue
        threading.Thread(target=handle_conn, args=(conn, addr), daemon=True).start()


if __name__ == "__main__":
    main()
