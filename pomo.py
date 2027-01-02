#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
pomo.mom（4K原盘免费下载）· 免登播放版 [影视仓 / TVBox py 线路]
================================================================
数据链路：
  首页/分类/搜索（HTML 列表页）→ 详情页解析夸克网盘分享链接
  → 夸克免登引擎展开文件（剧集/多清晰度版本）→ 直链播放（默认带本地并发加速代理）。

影视仓配置：
  {"key":"pomo","name":"4K原盘","type":3,"api":"./py/pomo_4K原盘免登播放.py",
   "searchable":1,"quickSearch":1,"filterable":0,"changeable":0}

ext 键（可选）：
  accel          "0"=关闭夸克本地并发加速（默认开：游客直链单连接限速）
  accel_thread   加速并发连接数（默认 96）
  quark_cookie   夸克登录态（不填走匿名免登）
"""

import html
import http.client as _lsp_http
import json
import os
import re
import ssl as _lsp_ssl
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote, urlsplit as _lsp_urlsplit

import requests
try:
    from requests.adapters import HTTPAdapter
    from urllib3.util.retry import Retry
except Exception:
    HTTPAdapter = None
    Retry = None

sys.path.append('..')
try:
    from base.spider import Spider
except ImportError:
    class Spider(object):
        def init(self, extend=""):
            pass

POMO_DEFAULT = "https://pomo.mom"
POMO_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
           "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")
MOBILE_UA = ("Mozilla/5.0 (Linux; Android 11; M2007J3SC Build/RKQ1.200826.002; wv) "
             "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/77.0.3865.120 "
             "MQQBrowser/6.2 TBS/045714 Mobile Safari/537.36")
PC_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
         "uc-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 "
         "Safari/537.36 Channel/pckk_other_ch")
GUEST_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")

VIDEO_EXT = ('.mp4', '.mkv', '.ts', '.iso', '.rmvb', '.avi', '.mov', '.mpeg', '.mpg',
             '.wmv', '.3gp', '.asf', '.m4v', '.flv', '.vob', '.strm', '.tp', '.f4v',
             '.webm', '.m2ts', '.ogv')

PAN_RES = [
    ("夸克", re.compile(r"https?://pan\.quark\.cn/s/[0-9a-zA-Z]+(?:\?pwd=\w+)?")),
]

# 站点分类：type_id → (显示名, 站内路径)
POMO_CATS = [
    ("huayurm", "华语热门", "/huayurm"),
    ("jiating", "家庭影院", "/jiating"),
    ("donghuadadiany", "动画大电影", "/donghuadadiany"),
    ("lengmenjiapian", "冷门佳片", "/lengmenjiapian"),
    ("paihangbang", "TOP250", "/paihangbang"),
    ("bluray", "蓝光原盘", "/sort/12"),
    ("dianshiju", "剧集", "/dianshiju"),
]
POMO_CAT_MAP = {cid: (name, path) for cid, name, path in POMO_CATS}

_CARD_RE = re.compile(r'<a href="https?://pomo\.mom/(\d+)"[^>]*>(.*?)</a>', re.S)
_H3_RE = re.compile(r"<h3[^>]*>(.*?)</h3>", re.S)
_IMGC_RE = re.compile(r'<img[^>]+src="([^"]+)"', re.S)
_TAGDIV_RE = re.compile(r'<div class="tag">(.*?)</div>', re.S)
_TITLE_RE = re.compile(r'<h2[^>]*class="[^"]*x-dbjs-title[^"]*"[^>]*>(.*?)</h2>', re.S)
_POSTER_RE = re.compile(r'<div class="x-dbjs-poster">\s*<img[^>]+src="([^"]+)"', re.S)
_INTRO_RE = re.compile(r"剧情简介</h3>\s*<p[^>]*>(.*?)</p>", re.S)
_META_RE = re.compile(r'<div class="meta-row[^"]*">\s*<span>(.*?)</span>(.*?)</div>', re.S)
_QUARK_RE = re.compile(r"https?://pan\.quark\.cn/s/[0-9a-zA-Z]+(?:\?pwd=\w+)?")


def _make_session():
    s = requests.Session()
    s.headers.update({"User-Agent": POMO_UA, "Accept-Language": "zh-CN,zh;q=0.9"})
    return s


def _clean(s):
    return html.unescape(re.sub(r"<[^>]+>", "", s or "")).strip()


def pomo_parse_list(page_html):
    """列表页卡片 → [{vod_id, vod_name, vod_pic, vod_remarks}]"""
    out, seen = [], set()
    for m in _CARD_RE.finditer(page_html or ""):
        vid, block = m.group(1), m.group(2)
        if vid in seen:
            continue
        hm = _H3_RE.search(block)
        if not hm:
            continue
        seen.add(vid)
        im = _IMGC_RE.search(block)
        tags = [_clean(t) for t in _TAGDIV_RE.findall(block)]
        out.append({
            "vod_id": vid,
            "vod_name": _clean(hm.group(1)),
            "vod_pic": im.group(1) if im else "",
            "vod_remarks": " · ".join(t for t in tags if t),
        })
    return out


def pomo_parse_detail(page_html):
    """详情页 → {title, pic, content, quarks, qt}"""
    s = page_html or ""
    title = ""
    m = _TITLE_RE.search(s)
    if m:
        title = _clean(m.group(1))
    title = re.sub(r"\s*[\(（]\d{4}[\)）]\s*$", "", title).strip()
    pic = ""
    m = _POSTER_RE.search(s)
    if m:
        pic = m.group(1)
    intro = ""
    m = _INTRO_RE.search(s)
    if m:
        intro = _clean(m.group(1))
    meta = []
    for mm in _META_RE.finditer(s):
        k = _clean(mm.group(1)).rstrip("：: ")
        v = _clean(mm.group(2))
        if v and v.upper() != "N/A":
            meta.append(f"{k}：{v}")
    content = "　".join(meta[:6])
    if intro:
        content = (content + "\n" + intro).strip()
    quarks = []
    for mm in _QUARK_RE.finditer(s):
        u = mm.group(0)
        if u not in quarks:
            quarks.append(u)
    # 画质提示：只取夸克链接所在锚点的 title / 文本（正文"4K原盘"是站名，不能当画质）
    # 页内模板字符串会把引号转义成 \"，两种写法都要认
    hint = ""
    mm = re.search(r'pan\.quark\.cn/s/[0-9a-zA-Z]+[^>]{0,400}?title=\\?"([^"\\]{2,300})', s, re.S)
    if mm:
        hint = mm.group(1)
    if not hint:
        mm = re.search(r'data-url=\\?"https?://pan\.quark\.cn/s/[^"\\]*\\?"[^>]*>([^<]{0,200})', s, re.S)
        if mm:
            hint = mm.group(1)
    qt = ""
    if re.search(r"4320p|(?<![0-9A-Za-z])8[Kk](?![0-9A-Za-z])", hint):
        qt = "8K"
    elif re.search(r"2160p|(?<![0-9A-Za-z])4[Kk](?![0-9A-Za-z])", hint, re.I):
        qt = "4K"
    return {"title": title, "pic": pic, "content": content, "quarks": quarks, "qt": qt}


class QuarkDrive:
    PC_API = "https://drive-pc.quark.cn/1/clouddrive"
    RICH_PREVIEW_URL = "https://drive.quark.cn/1/clouddrive/share/sharepage/rich_text/preview"
    VIDEO_ATTEMPTS = [
        ("https://drive.quark.cn/1/clouddrive", "h5", "https://vt.quark.cn"),
        ("https://drive.quark.cn/1/clouddrive", "pc", "https://pan.quark.cn"),
        ("https://drive-h.quark.cn/1/clouddrive", "h5", "https://pan.quark.cn"),
    ]
    SHARE_RE = re.compile(r"https?://pan\.quark\.cn/s/([0-9a-zA-Z]+)")
    DL_PR = "pc"

    def __init__(self, cookie=""):
        self.cookie = cookie
        self.session = requests.Session()
        self.session.headers.update({
            "User-Agent": PC_UA if cookie else GUEST_UA,
            "Referer": "https://pan.quark.cn/",
            "Accept": "application/json, text/plain, */*",
        })
        self._stoken_cache = {}

    @staticmethod
    def _parse_share(share_url, passcode=""):
        s = (share_url or "").strip()
        m = QuarkDrive.SHARE_RE.search(s)
        if not m:
            return "", ""
        pwd_id = m.group(1)
        url_pwd = ""
        if "pwd=" in s:
            url_pwd = s.split("pwd=", 1)[1].split("&", 1)[0].split("#", 1)[0]
        return pwd_id, (passcode or url_pwd or "")

    def _headers(self):
        h = {
            "Referer": "https://pan.quark.cn/",
            "User-Agent": PC_UA if self.cookie else GUEST_UA,
            "Accept": "application/json, text/plain, */*",
        }
        if self.cookie:
            h["Cookie"] = self.cookie
        return h

    def _cdn_clean_headers(self):
        return {"User-Agent": GUEST_UA, "Accept": "*/*", "Accept-Encoding": "identity"}

    def cookie_header(self):
        parts = []
        ck = getattr(self.session, "cookies", None)
        try:
            if isinstance(ck, dict):
                parts += ["%s=%s" % (k, v) for k, v in ck.items()]
            else:
                for c in ck:
                    parts.append("%s=%s" % (c.name, c.value))
        except Exception:
            pass
        if self.cookie:
            parts.append(self.cookie)
        return "; ".join(parts)

    def _post_json(self, url, body, headers=None, timeout=20):
        hdrs = {"User-Agent": PC_UA if self.cookie else GUEST_UA,
                "Content-Type": "application/json; charset=utf-8"}
        if headers:
            hdrs.update(headers)
        resp = self.session.post(url, json=body, headers=hdrs, timeout=timeout)
        resp.encoding = "utf-8"
        return resp.text

    def share_token(self, pwd_id, passcode=""):
        url = f"{self.PC_API}/share/sharepage/token?__t={int(time.time() * 1000)}"
        body = {"pwd_id": pwd_id, "passcode": passcode or ""}
        try:
            text = self._post_json(url, body, self._headers())
            data = json.loads(text)
        except Exception:
            return {}, ""
        if data.get("code") != 0:
            return data, ""
        stoken = (data.get("data") or {}).get("stoken", "")
        if stoken:
            self._stoken_cache[pwd_id] = stoken
        return data, stoken

    def _get_stoken(self, pwd_id, passcode=""):
        if pwd_id in self._stoken_cache:
            return self._stoken_cache[pwd_id]
        _, stoken = self.share_token(pwd_id, passcode)
        return stoken

    def list_videos(self, share_url, passcode="", limit=0):
        pwd_id, pc = self._parse_share(share_url, passcode)
        if not pwd_id:
            return []
        try:
            stoken = self._get_stoken(pwd_id, pc)
        except Exception:
            return []
        if not stoken:
            return []
        out = []
        self._walk(pwd_id, stoken, "0", out, depth=0, limit=limit, pdir_token="")
        return out

    def _walk(self, pwd_id, stoken, pdir_fid, out, depth, limit=0, pdir_token="", folder=""):
        if depth > 12 or (limit and len(out) >= limit):
            return
        page = 1
        while True:
            params = {
                "pr": "ucpro", "fr": "pc",
                "pwd_id": pwd_id, "stoken": stoken,
                "pdir_fid": pdir_fid, "force": 0,
                "_fetch_banner": 0, "_fetch_share": 0, "_fetch_total": 1,
                "_sort": "file_type:asc,file_name:asc",
                "share_fid_token": pdir_token,
                "_page": page, "_size": 50,
            }
            try:
                r = self.session.get(f"{self.PC_API}/share/sharepage/detail",
                                     params=params, headers=self._headers(), timeout=15)
                r.encoding = "utf-8"
                data = r.json()
            except Exception:
                break
            if data.get("code") != 0:
                break
            items = (data.get("data") or {}).get("list") or []
            if not items:
                break
            for it in items:
                is_dir = bool(it.get("dir")) or it.get("file_type") == 0
                if is_dir:
                    sub = ((folder + "/") if folder else "") + (it.get("file_name", "") or "")
                    self._walk(pwd_id, stoken, it.get("fid", "0"), out, depth + 1,
                               limit, pdir_token=it.get("share_fid_token", "") or "", folder=sub)
                else:
                    fname = it.get("file_name", "未命名")
                    is_video = (it.get("category") in (1, 2)
                                or fname.lower().endswith(VIDEO_EXT))
                    if (it.get("file") or it.get("file_type") == 1) and is_video:
                        out.append({"fid": it.get("fid", ""),
                                    "file_name": fname,
                                    "size": it.get("size", 0) or 0,
                                    "share_fid_token": it.get("share_fid_token", "") or "",
                                    "pwd_id": pwd_id, "stoken": stoken,
                                    "folder": folder})
                if limit and len(out) >= limit:
                    return
            meta = data.get("metadata") or {}
            size = meta.get("_size", 50)
            count = meta.get("_count", len(items))
            total = meta.get("_total", len(items))
            if count < size or page * size >= total:
                break
            page += 1

    @staticmethod
    def _iter_video_urls(data):
        if isinstance(data, dict):
            for v in data.values():
                yield from QuarkDrive._iter_video_urls(v)
        elif isinstance(data, list):
            for v in data:
                yield from QuarkDrive._iter_video_urls(v)
        elif isinstance(data, str) and data.startswith("http"):
            yield data

    def _rich_preview(self, pwd_id, stoken, fid, fid_token):
        headers = {
            "User-Agent": GUEST_UA,
            "Accept": "application/json, text/plain, */*",
            "Referer": "https://vt.quark.cn/",
            "Origin": "https://vt.quark.cn",
            "x-clouddrive-st": "null",
        }
        params = {
            "fid": fid, "fid_token": fid_token,
            "fr": "h5", "pr": "ucpro",
            "pwd_id": pwd_id, "stoken": stoken,
        }
        try:
            r = self.session.get(self.RICH_PREVIEW_URL, params=params,
                                 headers=headers, timeout=15)
            if "text/html" in r.headers.get("Content-Type", "").lower():
                return ""
            d = r.json()
            if d.get("code") != 0:
                return ""
            return (d.get("data") or {}).get("download_url") or ""
        except Exception:
            return ""

    def _video_preview(self, pwd_id, stoken, fid, fid_token):
        fallback_m3u8 = ""
        for base, fr, site in self.VIDEO_ATTEMPTS:
            headers = {
                "User-Agent": GUEST_UA,
                "Accept": "application/json, text/plain, */*",
                "Referer": site + "/",
                "Origin": site,
                "x-clouddrive-st": "null",
            }
            params = {
                "fid": fid, "fid_token": fid_token,
                "fr": fr, "pr": "ucpro",
                "pwd_id": pwd_id, "stoken": stoken,
                "resolution": "low,normal,high,super,2k,4k",
                "supports": "fmp4,m3u8,dolby_vision",
            }
            try:
                r = self.session.get(base + "/share/sharepage/video/preview",
                                     params=params, headers=headers, timeout=15)
                if "text/html" in r.headers.get("Content-Type", "").lower():
                    continue
                d = r.json()
                if d.get("code") != 0:
                    continue
                data = d.get("data") or {}
                for v in self._iter_video_urls(data):
                    if "drive.quark.cn" in v or "dl-c-" in v:
                        if ".m3u8" not in v.lower():
                            return v
                        if not fallback_m3u8:
                            fallback_m3u8 = v
            except Exception:
                continue
        return fallback_m3u8

    def _warm_session(self, pwd_id, stoken):
        names = set()
        ck = getattr(self.session, "cookies", None)
        try:
            if isinstance(ck, dict):
                names = set(ck.keys())
            else:
                names = {c.name for c in ck}
        except Exception:
            pass
        if "__pugs" in names:
            return
        try:
            self._walk(pwd_id, stoken, "0", [], depth=0, limit=1)
        except Exception:
            pass

    def _file_download(self, pwd_id, stoken, fid, fid_token):
        self._warm_session(pwd_id, stoken)
        body = {"fids": [fid], "fids_token": [fid_token], "pwd_id": pwd_id, "stoken": stoken}
        url = f"{self.PC_API}/file/download?pr={self.DL_PR}&fr=pc"
        try:
            text = self._post_json(url, body, self._headers())
            data = json.loads(text)
        except Exception:
            return {}
        arr = data.get("data") or []
        if not arr:
            return {}
        it = arr[0]
        dl = it.get("download_url", "") or ""
        if not dl:
            return {}
        h = {"User-Agent": PC_UA, "Accept-Encoding": "identity", "Referer": "https://pan.quark.cn"}
        ck = self.cookie_header()
        if ck:
            h["Cookie"] = ck
        return {"url": dl, "size": int(it.get("size") or 0),
                "name": it.get("file_name", ""), "headers": h}

    def download_info(self, pwd_id, fid, fid_token):
        try:
            stoken = self._get_stoken(pwd_id) or ""
        except Exception:
            stoken = ""
        if not stoken:
            return {}
        if self.cookie:
            res = self._file_download(pwd_id, stoken, fid, fid_token)
            if res.get("url"):
                return res
        dl = self._rich_preview(pwd_id, stoken, fid, fid_token)
        if not dl:
            dl = self._video_preview(pwd_id, stoken, fid, fid_token)
        if dl:
            return {"url": dl, "size": 0, "name": "", "headers": self._cdn_clean_headers()}
        if not self.cookie:
            return self._file_download(pwd_id, stoken, fid, fid_token)
        return {}

    def download_url_anon(self, pwd_id, fid, fid_token):
        return self.download_info(pwd_id, fid, fid_token).get("url", "") or ""

    def play_anonymous(self, pwd_id, fid, fid_token):
        info = self.download_info(pwd_id, fid, fid_token)
        dl = info.get("url", "") or ""
        if not dl:
            return {"parse": 0, "url": "", "header": self._headers()}
        return {"parse": 0, "url": dl, "header": info.get("headers") or self._cdn_clean_headers()}

    def stream_alive(self, dl, timeout=6, headers=None):
        if not dl:
            return False
        h = dict(headers or self._cdn_clean_headers())
        h["Range"] = "bytes=0-0"
        try:
            try:
                r = requests.get(dl, headers=h, stream=True, timeout=timeout)
            except TypeError:
                r = requests.get(dl, headers=h, timeout=timeout)
            ok = r.status_code in (200, 206)
            try:
                r.close()
            except Exception:
                pass
            return ok
        except Exception:
            return False


_LSP_TL = threading.local()


class LocalStreamProxy:
    _inst = None
    _tls_ctx = None
    _tls_lock = threading.Lock()

    @classmethod
    def instance(cls):
        if cls._inst is None:
            cls._inst = cls()
        return cls._inst

    def __init__(self):
        self._srv = None
        self._port = 0
        self._items = {}
        self._seq = 0
        self._lock = threading.Lock()
        self.thread = 128
        self.block = 256 << 10
        self.preload = 4 << 20
        self.cache_max = 24 << 20
        self._pool = ThreadPoolExecutor(max_workers=192)
        self._warm_pool = ThreadPoolExecutor(max_workers=16)

    def _ensure_server(self):
        if self._srv is not None:
            return True
        try:
            import http.server as _hs
            import socketserver as _ss
            outer = self

            class _Handler(_hs.BaseHTTPRequestHandler):
                protocol_version = "HTTP/1.1"
                timeout = 30

                def log_message(self, *a):
                    pass

                def do_HEAD(self):
                    self.do_GET()

                def do_GET(self):
                    outer._handle(self)

            class _Server(_ss.ThreadingMixIn, _hs.HTTPServer):
                daemon_threads = True
                allow_reuse_address = True

                def handle_error(self, request, client_address):
                    pass

            self._srv = _Server(("127.0.0.1", 0), _Handler)
            self._port = self._srv.server_address[1]
            threading.Thread(target=self._srv.serve_forever,
                             kwargs={"poll_interval": 0.3}, daemon=True).start()
            return True
        except Exception:
            self._srv = None
            return False

    def base_url(self):
        return "http://127.0.0.1:%d" % self._port

    def register(self, url, headers=None, size=0, refresh=None):
        if not url or not self._ensure_server():
            return ""
        it = {"url": url, "headers": dict(headers or {}), "size": int(size or 0),
              "refresh": refresh, "cache": {}, "corder": [], "csize": 0, "busy": {}}
        with self._lock:
            self._seq += 1
            sid = "%08x" % ((self._seq * 2654435761) & 0xFFFFFFFF)
            self._items[sid] = it
            if len(self._items) > 96:
                for k in list(self._items.keys())[:48]:
                    self._items.pop(k, None)
        self._start_warm(it)
        return sid

    @staticmethod
    def _tls():
        if LocalStreamProxy._tls_ctx is None:
            with LocalStreamProxy._tls_lock:
                if LocalStreamProxy._tls_ctx is None:
                    try:
                        LocalStreamProxy._tls_ctx = _lsp_ssl._create_unverified_context()
                    except Exception:
                        ctx = _lsp_ssl.create_default_context()
                        ctx.check_hostname = False
                        ctx.verify_mode = _lsp_ssl.CERT_NONE
                        LocalStreamProxy._tls_ctx = ctx
        return LocalStreamProxy._tls_ctx

    @staticmethod
    def _split(url):
        u = _lsp_urlsplit(url)
        scheme = (u.scheme or "https").lower()
        host = u.hostname or ""
        port = u.port or (443 if scheme == "https" else 80)
        path = u.path or "/"
        if u.query:
            path += "?" + u.query
        return scheme, host, port, path

    def _conn(self, url):
        scheme, host, port, _p = self._split(url)
        key = (scheme, host, port)
        c = getattr(_LSP_TL, "c", None)
        if c is not None and getattr(_LSP_TL, "k", None) == key:
            return c
        if c is not None:
            try:
                c.close()
            except Exception:
                pass
        if scheme == "https":
            c = _lsp_http.HTTPSConnection(host, port, timeout=30, context=self._tls())
        else:
            c = _lsp_http.HTTPConnection(host, port, timeout=30)
        _LSP_TL.c = c
        _LSP_TL.k = key
        return c

    @staticmethod
    def _drop():
        c = getattr(_LSP_TL, "c", None)
        if c is not None:
            try:
                c.close()
            except Exception:
                pass
        _LSP_TL.c = None
        _LSP_TL.k = None

    def _maybe_refresh(self, it):
        if not it.get("refresh"):
            return False
        lock = it.setdefault("_rlock", threading.Lock())
        with lock:
            if time.time() - it.get("_refreshed_at", 0) < 15:
                return bool(it.get("url"))
            it["_refreshed_at"] = time.time()
            try:
                url, headers = it["refresh"]() or ("", {})
                if url:
                    it["url"] = url
                    it["headers"] = dict(headers or {})
                    return True
            except Exception:
                pass
            return False

    def _fetch_block(self, it, start, end):
        sh = int(it.get("shift") or 0)
        want = end - start + 1
        if want <= 0:
            return b""
        for attempt in range(3):
            url = it.get("url") or ""
            if not url:
                return b""
            h = dict(it.get("headers") or {})
            h["Range"] = "bytes=%d-%d" % (start + sh, end + sh)
            h["Accept-Encoding"] = "identity"
            h.setdefault("User-Agent", "Mozilla/5.0")
            try:
                _scheme, _host, _port, path = self._split(url)
                c = self._conn(url)
                c.request("GET", path, headers=h)
                r = c.getresponse()
                if r.status not in (200, 206):
                    try:
                        r.read(8192)
                    except Exception:
                        pass
                    self._drop()
                    if self._maybe_refresh(it):
                        continue
                    return b""
                buf, got = [], 0
                while got < want:
                    d = r.read(min(131072, want - got))
                    if not d:
                        break
                    buf.append(d)
                    got += len(d)
                if got >= want:
                    return b"".join(buf)[:want]
                self._drop()
            except Exception:
                self._drop()
                if attempt < 2 and self._maybe_refresh(it):
                    continue
        return b""

    def _total_size(self, it):
        if it.get("size"):
            return it["size"]
        lock = it.setdefault("_slock", threading.Lock())
        with lock:
            if it.get("size"):
                return it["size"]
            sh = int(it.get("shift") or 0)
            url = it.get("url") or ""
            try:
                h = dict(it.get("headers") or {})
                h["Range"] = "bytes=%d-%d" % (sh, sh)
                h["Accept-Encoding"] = "identity"
                h.setdefault("User-Agent", "Mozilla/5.0")
                _scheme, _host, _port, path = self._split(url)
                c = self._conn(url)
                c.request("GET", path, headers=h)
                r = c.getresponse()
                m = re.search(r"/(\d+)\s*$", r.getheader("Content-Range") or "")
                if m:
                    it["size"] = int(m.group(1))
                ct = r.getheader("Content-Type")
                if ct:
                    it["ctype"] = ct
                try:
                    r.read(4096)
                except Exception:
                    pass
                self._drop()
            except Exception:
                self._drop()
        return it.get("size") or 0

    @staticmethod
    def _parse_range(hdr, total):
        start, end = 0, (total - 1 if total else 0)
        if hdr:
            m = re.search(r"bytes=(\d*)-(\d*)", hdr)
            if m:
                s, e = m.group(1), m.group(2)
                if s == "" and e:
                    n = int(e)
                    start = max(0, total - n)
                    end = total - 1
                else:
                    start = int(s or 0)
                    end = int(e) if e else (total - 1 if total else start)
        if total and end >= total:
            end = total - 1
        if end < start:
            end = start
        return start, end

    def _sniff(self, it):
        lock = it.setdefault("_slock", threading.Lock())
        with lock:
            if "_sniffed" in it:
                return
            it["_sniffed"] = True
            head = b""
            try:
                head = self._fetch_range(it, 0, 511) or b""
            except Exception:
                pass
            it["shift"], it["ctype"] = self._sniff_head(head, it.get("url") or "")

    @staticmethod
    def _sniff_head(head, url):
        shift, ctype = 0, ""
        if head:
            i = head.find(b"\x1a\x45\xdf\xa3", 0, 48)
            j = head.find(b"ftyp", 0, 48)
            if j >= 4 and not (8 <= int.from_bytes(head[j - 4:j], "big") <= 64):
                j = -1
            if i >= 0 and (j < 4 or i <= j - 4):
                shift, ctype = i, "video/x-matroska"
            elif j >= 4:
                shift = j - 4
                ctype = "video/quicktime" if head[j + 4:j + 6] == b"qt" else "video/mp4"
            elif head[:3] == b"FLV":
                ctype = "video/x-flv"
            elif len(head) >= 377 and head[0] == 0x47 and head[188] == 0x47 and head[376] == 0x47:
                ctype = "video/mp2t"
            elif head[:3] == b"ID3" or head[:2] in (b"\xff\xfb", b"\xff\xf3", b"\xff\xf2"):
                ctype = "audio/mpeg"
        if not ctype:
            ctype = LocalStreamProxy._ext_mime(url)
        return shift, ctype

    @staticmethod
    def _ext_mime(url):
        ext = os.path.splitext((url or "").split("?")[0].lower())[1]
        return {".mp4": "video/mp4", ".mkv": "video/x-matroska", ".flv": "video/x-flv",
                ".ts": "video/mp2t", ".m3u8": "application/vnd.apple.mpegurl",
                ".avi": "video/x-msvideo", ".mov": "video/quicktime"}.get(ext, "video/mp4")

    def _fetch_range(self, it, start, end):
        return self._fetch_block(it, start, end)

    def _chunk(self, off):
        if off < (16 << 20):
            return 64 << 10
        if off < (64 << 20):
            return 128 << 10
        return max(65536, int(self.block or (256 << 10)))

    def _cache_put(self, it, p, d):
        cache = it.get("cache")
        if cache is None or p in cache:
            return
        cache[p] = d
        it["csize"] = it.get("csize", 0) + len(d)
        order = it.setdefault("corder", [])
        order.append(p)
        cap = max(4 << 20, int(self.cache_max or (24 << 20)))
        while it["csize"] > cap and order:
            k = order.pop(0)
            old = cache.pop(k, None)
            if old is not None:
                it["csize"] -= len(old)

    def _queue_block(self, it, p, b, pool=None):
        hit = it.get("cache", {}).get(p)
        if hit is not None and len(hit) == b - p + 1:
            return None
        busy = it.setdefault("busy", {})
        cur = busy.get(p)
        if cur is not None and cur[0] == b:
            return cur[1]
        f = (pool or self._pool).submit(self._fetch_block, it, p, b)
        busy[p] = (b, f)

        def _done(ff, p=p, b=b):
            try:
                d = ff.result()
            except Exception:
                d = b""
            if d and len(d) == b - p + 1:
                self._cache_put(it, p, d)
            cur2 = busy.get(p)
            if cur2 is not None and cur2[1] is ff:
                busy.pop(p, None)

        f.add_done_callback(_done)
        return f

    def _start_warm(self, it):
        if it.get("warm") or self.preload <= 0:
            return
        it["warm"] = True

        def run():
            try:
                self._sniff(it)
                total = self._total_size(it) - int(it.get("shift") or 0)
                if total <= 0:
                    return
                top = min(total, self.preload)
                jobs, p = [], 0
                while p < top:
                    b = min(top - 1, p + self._chunk(p) - 1)
                    jobs.append((p, b))
                    p = b + 1
                for a, b in jobs:
                    self._queue_block(it, a, b, pool=self._warm_pool)
            except Exception:
                pass

        try:
            threading.Thread(target=run, daemon=True).start()
        except Exception:
            pass

    def _pump(self, it, handler, start, end):
        total = end - start + 1
        if total <= 0:
            return True
        wfile = handler.wfile
        bounds, pos = [], start
        while pos <= end:
            b = min(end, pos + self._chunk(pos - start) - 1)
            bounds.append((pos, b))
            pos = b + 1
        n = len(bounds)
        W = max(1, int(self.thread or 128))
        look = min(n, W * 2)
        cache = it.setdefault("cache", {})
        pending = {}
        idx = 0

        def push(i):
            p, b = bounds[i]
            hit = cache.get(p)
            if hit is not None and len(hit) == b - p + 1:
                pending[p] = hit
                return
            pending[p] = self._queue_block(it, p, b)

        while idx < look:
            push(idx)
            idx += 1

        ok = True
        for k in range(n):
            p, b = bounds[k]
            v = pending.pop(p, None)
            if v is None:
                hit = cache.get(p)
                if hit is not None and len(hit) == b - p + 1:
                    v = hit
                else:
                    v = self._queue_block(it, p, b) or self._pool.submit(self._fetch_block, it, p, b)
            if isinstance(v, bytes):
                d = v
            else:
                try:
                    d = v.result(timeout=90)
                except Exception:
                    d = b""
            if not d:
                ok = False
                break
            try:
                wfile.write(d)
                wfile.flush()
            except Exception:
                ok = False
                break
            while idx < n and len(pending) < look:
                push(idx)
                idx += 1
        return ok

    @staticmethod
    def _empty(handler, code):
        try:
            handler.send_response(code)
            handler.send_header("Content-Length", "0")
            handler.end_headers()
        except Exception:
            pass

    def _handle(self, handler):
        try:
            path = handler.path.split("?")[0].strip("/")
            parts = path.split("/")
            if len(parts) != 2 or parts[0] not in ("s", "probe"):
                self._empty(handler, 404)
                return
            mode, sid = parts
            with self._lock:
                it = self._items.get(sid)
            if not it:
                self._empty(handler, 404)
                return
            if mode == "probe":
                body = self._fetch_range(it, 0, 255)
                handler.send_response(200 if body else 502)
                handler.send_header("Content-Type", "application/octet-stream")
                handler.send_header("Content-Length", str(len(body)))
                handler.end_headers()
                if body:
                    handler.wfile.write(body)
                return
            self._sniff(it)
            total = self._total_size(it) - int(it.get("shift") or 0)
            if total <= 0:
                self._empty(handler, 502)
                return
            raw = handler.headers.get("Range") or ""
            first = re.search(r"bytes=(\d+)", raw)
            if first and total and int(first.group(1)) >= total:
                handler.send_response(416)
                handler.send_header("Content-Range", "bytes */%d" % total)
                handler.send_header("Content-Length", "0")
                handler.end_headers()
                return
            start, end = self._parse_range(raw, total)
            length = end - start + 1
            has_range = bool(handler.headers.get("Range"))
            handler.send_response(206 if has_range else 200)
            handler.send_header("Content-Type", it.get("ctype") or self._ext_mime(it.get("url") or ""))
            handler.send_header("Accept-Ranges", "bytes")
            handler.send_header("Content-Length", str(length))
            if has_range:
                handler.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, total))
            handler.end_headers()
            if handler.command == "HEAD":
                return
            if not self._pump(it, handler, start, end):
                handler.close_connection = True
        except Exception:
            try:
                handler.send_response(500)
                handler.send_header("Content-Length", "0")
                handler.end_headers()
            except Exception:
                pass



class Spider(Spider):
    def init(self, extend=""):
        try:
            ext = json.loads(extend) if isinstance(extend, str) and extend else (extend or {})
        except Exception:
            ext = {}
        if not isinstance(ext, dict):
            ext = {}
        self.session = _make_session()
        self.quark = QuarkDrive(str(ext.get("quark_cookie", "") or ext.get("cookie", "")))
        self.proxy = LocalStreamProxy.instance()
        self.accel_on = str(ext.get("accel", "1")).strip().lower() not in ("0", "false", "no", "off")
        try:
            self.proxy.thread = max(1, min(128, int(ext.get("accel_thread", "96") or 96)))
        except Exception:
            self.proxy.thread = 96
        self._slow_cache = {}
        self._proxy_ok_at = 0

    def getName(self):
        return "4K原盘"

    def isVideoFormat(self, url):
        return str(url or "").lower().split("?")[0].endswith(VIDEO_EXT)

    def manualVideoCheck(self):
        return False

    def localProxy(self, params):
        return []

    # ---------- 页面抓取 ----------

    def _fetch(self, path):
        url = path if str(path).startswith("http") else POMO_DEFAULT + path
        r = self.session.get(url, timeout=15)
        r.encoding = "utf-8"
        return r.text if r.status_code < 400 else ""

    def _list(self, path):
        try:
            return pomo_parse_list(self._fetch(path))
        except Exception:
            return []

    # ---------- 影视仓接口 ----------

    def homeContent(self, filter):
        return {"class": [{"type_id": cid, "type_name": name} for cid, name, _ in POMO_CATS]}

    def homeVideoContent(self):
        return {"list": self._list("/")}

    def categoryContent(self, tid, pg, filter, extend):
        try:
            pg = max(1, int(pg or 1))
        except Exception:
            pg = 1
        cid = str(tid or "home")
        if cid not in POMO_CAT_MAP:
            return {"list": [], "page": pg, "pagecount": 1, "limit": 90, "total": 0}
        path = POMO_CAT_MAP[cid][1]
        if pg > 1:
            path += "/page/%d" % pg
        vods = self._list(path)
        return {"list": vods, "page": pg, "pagecount": 999, "limit": 90, "total": 999999}

    def searchContent(self, key, quick, pg="1"):
        try:
            if int(pg or 1) > 1:
                return {"list": []}
        except Exception:
            pass
        return {"list": self._list("/?keyword=" + quote(str(key or "")))}

    def detailContent(self, array):
        if not array:
            return {"list": []}
        vid = str(array[0] or "").strip()
        url = vid if vid.startswith("http") else POMO_DEFAULT + "/" + vid
        try:
            page = self._fetch(url)
        except Exception:
            page = ""
        info = pomo_parse_detail(page)
        title = info["title"]
        if not title and len(array) > 1:
            extra = array[1]
            if isinstance(extra, dict):
                extra = extra.get("vod_name", "")
            title = str(extra or "").strip()
        title = title or vid
        try:
            return {"list": [self._build_vod(vid, title, info["pic"], info["content"],
                                             info["quarks"], info["qt"])]}
        except Exception:
            return {"list": []}

    # ---------- 选集显示名 ----------

    @staticmethod
    def _fmt_size(sz):
        try:
            sz = int(sz or 0)
        except Exception:
            sz = 0
        if sz >= 1073741824:
            return "%.1fG" % (sz / 1073741824)
        if sz > 0:
            return "%.0fM" % (sz / 1048576)
        return ""

    _EP_NUM_RES = [
        re.compile(r"[Ss]\d{1,2}[Ee](\d{1,3})"),
        re.compile(r"\b[Ee][Pp]?(\d{1,3})\b"),
        re.compile(r"第\s*(\d{1,3})\s*[集期话回]"),
        re.compile(r"^(\d{1,3})[ ._\-]"),
        re.compile(r"\[(\d{1,3})\]"),
        re.compile(r"^(\d{1,4})$"),          # 01.mkv 去扩展名后就是纯数字
    ]

    def _ep_num_only(self, fname):
        base = re.sub(r"\.[a-zA-Z0-9]{2,4}$", "", fname or "").strip() or ""
        for rx in self._EP_NUM_RES:
            m = rx.search(base)
            if m:
                return int(m.group(1))
        return None

    def _ep_suffix(self, fname, size=0, name=""):
        base = re.sub(r"\.[a-zA-Z0-9]{2,4}$", "", fname or "").strip() or ""
        mq = re.search(r"4320p|2160p|1080p|720p|[48][Kk]", base)
        q = ""
        if mq:
            q = {"2160P": "4K", "4320P": "8K"}.get(mq.group(0).upper(), mq.group(0))
        parts = []
        if q and q not in (name or ""):
            parts.append(q)
        sz = self._fmt_size(size)
        if sz:
            parts.append(sz)
        me = re.search(r"\.([a-zA-Z0-9]{2,4})$", (fname or "").strip())
        if me:
            parts.append(me.group(1).upper())
        return "·".join(parts)

    def _ep_display(self, title, fname, idx, size=0, num=None):
        base = re.sub(r"\.[a-zA-Z0-9]{2,4}$", "", fname or "").strip() or (fname or "")
        if num is None:
            for rx in self._EP_NUM_RES:
                m = rx.search(base)
                if m:
                    num = int(m.group(1))
                    break
        if num is not None:
            name = "第%02d集" % num
        elif re.search(r"[\u4e00-\u9fff]", base) and len(base) <= 24:
            name = base
        elif title:
            name = title if idx == 1 else "%s %02d" % (title, idx)
        else:
            name = base[:20]
        suf = self._ep_suffix(fname, size, name)
        if suf:
            name += suf if (name.startswith("第") and name.endswith("集")) else "·" + suf
        return name.replace("$", " ").replace("#", " ").strip()

    @staticmethod
    def _qtag(items):
        q = ""
        for it in items or []:
            fn = it.get("file_name", "") or ""
            if re.search(r"4320p|(?:^|[^A-Za-z0-9])8[Kk](?:$|[^A-Za-z0-9])", fn):
                return "8K"
            if re.search(r"2160p|(?:^|[^A-Za-z0-9])4[Kk](?:$|[^A-Za-z0-9])", fn, re.I):
                q = "4K"
        return q

    def _is_episodic(self, items):
        known = sum(1 for it in items if self._ep_num_only(it.get("file_name", "")) is not None)
        return known >= 2 and known * 2 >= len(items)

    def _sort_items(self, items):
        def key(it):
            n = self._ep_num_only(it.get("file_name", ""))
            if n is not None:
                return (0, n, 0)
            return (1, 0, -(it.get("size") or 0))
        return sorted(items, key=key)

    def _dedup_by_ep(self, items):
        best, rest = {}, []
        for it in items:
            n = self._ep_num_only(it.get("file_name", ""))
            if n is None:
                rest.append(it)
                continue
            cur = best.get(n)
            if cur is None or (it.get("size") or 0) > (cur.get("size") or 0):
                best[n] = it
        return [best[k] for k in sorted(best)] + rest

    @staticmethod
    def _common_prefix(paths):
        if len(paths) < 2:
            return ""
        parts = [str(p or "").split("/") for p in paths]
        i = 0
        while all(len(x) > i for x in parts) and len({x[i] for x in parts}) == 1:
            i += 1
        return "/".join(parts[0][:i])

    @staticmethod
    def _qt_of_text(txt):
        if re.search(r"4320p|(?<![0-9A-Za-z])8[Kk](?![0-9A-Za-z])", txt or ""):
            return "8K"
        if re.search(r"2160p|(?<![0-9A-Za-z])4[Kk](?![0-9A-Za-z])", txt or "", re.I):
            return "4K"
        return ""

    @staticmethod
    def _mk_play(it):
        return "Q~%s+%s+%s" % (it.get("pwd_id", ""), it.get("fid", ""),
                               it.get("share_fid_token", ""))

    def _build_vod(self, vod_id, title, pic, content, quark_links, hint_qt=""):
        raw, seen_fp = [], set()
        for link in quark_links:
            try:
                items = self.quark.list_videos(link, limit=500)
            except Exception:
                items = []
            if not items:
                continue
            fp = tuple(it.get("fid", "") for it in items)
            if fp in seen_fp:
                continue
            seen_fp.add(fp)
            groups = {}
            for it in items:
                groups.setdefault(it.get("folder", "") or "", []).append(it)
            keys = list(groups)
            common = self._common_prefix(keys) if len(keys) > 1 else ""
            for fkey in keys:
                gitems = self._dedup_by_ep(self._sort_items(groups[fkey]))
                desc = ""
                if len(keys) > 1:
                    desc = (fkey[len(common):].strip("/") if common else fkey).strip()
                    if not desc:
                        desc = "其它"
                eps = []
                for i, it in enumerate(gitems):
                    lb = self._ep_display(title, it.get("file_name", ""), i + 1, it.get("size"))
                    eps.append("%s$%s" % (lb, self._mk_play(it)))
                qt = self._qtag(gitems) or self._qt_of_text(desc) or hint_qt
                head = "夸克·" + title
                if desc:
                    head += "·" + desc
                if qt and qt not in head:
                    head += "·" + qt
                if self._is_episodic(gitems):
                    label = "%s %d集" % (head, len(eps))
                elif len(eps) > 1:
                    label = "%s %d版本" % (head, len(eps))
                else:
                    label = head
                raw.append((len(eps), label, eps))
        play_from, play_url, used = [], [], {}
        for cnt, label, eps in sorted(raw, key=lambda x: -x[0]):
            idx = used.get(label, 0) + 1
            used[label] = idx
            if idx > 1:
                label = "%s #%d" % (label, idx)
            play_from.append(label)
            play_url.append("#".join(eps))
        if not play_from:
            play_from, play_url = ["提示"], ["该资源没有可用夸克网盘链接$none"]
        return {"vod_id": vod_id, "vod_name": title, "vod_pic": pic, "vod_content": content,
                "vod_play_from": "$$$".join(play_from),
                "vod_play_url": "$$$".join(play_url)}

    def _slow_link(self, url, headers, probe=98304, budget=0.35):
        ent = self._slow_cache.get(url)
        if ent and time.time() - ent[1] < 1800:
            return ent[0]
        slow = True
        try:
            h = dict(headers)
            h["Range"] = "bytes=0-%d" % (probe - 1)
            t0 = time.time()
            r = requests.get(url, headers=h, stream=True, timeout=(6, 10))
            if r.status_code not in (200, 206):
                try:
                    r.close()
                except Exception:
                    pass
            else:
                got = 0
                for c in r.iter_content(32768):
                    if not c:
                        continue
                    got += len(c)
                    if got >= probe:
                        break
                try:
                    r.close()
                except Exception:
                    pass
                slow = got > 0 and (time.time() - t0) > budget
        except Exception:
            pass
        self._slow_cache[url] = (slow, time.time())
        return slow

    def _proxy_alive(self, sid, timeout=5):
        if time.time() - getattr(self, "_proxy_ok_at", 0) < 300:
            return True
        try:
            url = "%s/probe/%s" % (self.proxy.base_url(), sid)
            s = requests.Session()
            s.trust_env = False
            r = s.get(url, timeout=timeout, stream=True)
            ok = r.status_code == 200
            try:
                r.close()
            except Exception:
                pass
            if ok:
                self._proxy_ok_at = time.time()
            return ok
        except Exception:
            return False

    def _quark_fresh_link(self, pwd_id, fid, fid_token=None):
        info = self.quark.download_info(pwd_id, fid, fid_token) if fid_token else {}
        if not info:
            try:
                for it in self.quark.list_videos("https://pan.quark.cn/s/%s" % pwd_id, limit=300):
                    if it.get("fid") == fid:
                        info = self.quark.download_info(pwd_id, fid, it["share_fid_token"])
                        break
            except Exception:
                pass
        dl = (info or {}).get("url") or ""
        if not dl:
            return "", {}, 0
        h = (info or {}).get("headers") or self.quark._cdn_clean_headers()
        return dl, h, int((info or {}).get("size") or 0)

    def _quark_play(self, pwd_id, fid, fid_token):
        dl, headers, size = self._quark_fresh_link(pwd_id, fid, fid_token)
        if not dl:
            return {"parse": 0, "msg": "夸克直链获取失败，请重试或换集"}
        direct = {"parse": 0, "url": dl, "header": headers}
        if not self.accel_on or ".m3u8" in dl.lower():
            return direct
        try:
            if self.quark.cookie and not self._slow_link(dl, headers):
                return direct
            refresh = lambda: self._quark_fresh_link(pwd_id, fid)[:2]
            sid = self.proxy.register(dl, headers, size, refresh=refresh)
            if not sid:
                return direct
            if not self._proxy_alive(sid):
                return direct
            return {"parse": 0, "url": "%s/s/%s" % (self.proxy.base_url(), sid),
                    "header": {"User-Agent": headers.get("User-Agent", GUEST_UA)}}
        except Exception:
            return direct

    def playerContent(self, flag, play_id, vipFlags):
        play_id = str(play_id or "")
        if not play_id or play_id == "none":
            return {"parse": 0, "msg": "该资源没有可用夸克链接"}
        if play_id.startswith("Q~"):
            try:
                pwd_id, fid, fid_token = play_id[2:].split("+", 2)
                return self._quark_play(pwd_id, fid, fid_token)
            except Exception as e:
                return {"parse": 0, "msg": "夸克解析失败: %s" % e}
        if play_id.startswith("http"):
            if re.search(r"https?://pan\.quark\.cn/s/", play_id):
                try:
                    items = self.quark.list_videos(play_id)
                except Exception:
                    items = []
                if items:
                    it = items[0]
                    return self._quark_play(it["pwd_id"], it["fid"], it["share_fid_token"])
                return {"parse": 0, "msg": "夸克分享解析失败，请重试"}
            return {"parse": 0, "url": play_id}
        return {"parse": 0, "msg": "不支持的播放项"}
