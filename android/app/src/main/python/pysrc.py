# -*- coding: utf-8 -*-
"""APK 内置 py 源桥接：把 TVBox 风格的 py 爬虫（junso=盘搜免登 / pomo=4K原盘）在手机上跑。
   由 MainActivity 的 PySrc JS 桥调用，返回 JSON 字符串。"""
import json
import os
import re
import importlib.util

_DIR = os.path.dirname(os.path.abspath(__file__))
_FILES = {"junso": "junso.py", "pomo": "pomo.py"}
_SP = {}


_DIRC = None          # 用户添加的 py 源目录（Android filesDir，由 Java 传入）


def set_dir(d):
    global _DIRC
    _DIRC = d
    return "ok"


def _custom_path(name):
    return os.path.join(_DIRC or _DIR, "py_" + name + ".py")


def _has_source(name):
    if name in _FILES:
        return True
    if _DIRC:
        try:
            return os.path.isfile(_custom_path(name))
        except Exception:
            return False
    return False


def sources():
    """已安装的 py 源列表：[{name,title}]（内置 2 个 + 用户添加的）"""
    out = [{"name": "junso", "title": "盘搜免登"}, {"name": "pomo", "title": "4K原盘"}]
    if _DIRC and os.path.isdir(_DIRC):
        try:
            for fn in sorted(os.listdir(_DIRC)):
                if fn.startswith("py_") and fn.endswith(".py"):
                    nm = fn[3:-3]
                    out.append({"name": nm, "title": nm})
                elif fn.startswith("cms_") and fn.endswith(".json"):
                    nm = fn[4:-5]
                    out.append({"name": nm, "title": nm})
        except Exception:
            pass
    return _dumps(out)


def add(name, code, title=""):
    """保存用户添加的 py 爬虫（源码文本）"""
    try:
        nm = re.sub(r"[^A-Za-z0-9_]", "", str(name or ""))[:24] or "my_src"
        if not code:
            return _dumps({"ok": False, "error": "空文件"})
        is_cms = code.lstrip().startswith('{"__cms"')
        if not is_cms and "def " not in code and "class " not in code:
            return _dumps({"ok": False, "error": "文件内容不像 py 爬虫源码"})
        if not _DIRC:
            return _dumps({"ok": False, "error": "no dir"})
        if is_cms:
            with open(os.path.join(_DIRC, "cms_" + nm + ".json"), "w", encoding="utf-8") as f:
                f.write(code)
        else:
            with open(_custom_path(nm), "w", encoding="utf-8") as f:
                f.write(code)
        _SP.pop(nm, None)
        print("[pysrc] add %s ok (%d b)" % (nm, len(code)))
        return _dumps({"ok": True, "name": nm})
    except Exception as e:
        print("[pysrc] add FAIL: %r" % e)
        return _dumps({"ok": False, "error": str(e)[:150]})


def remove(name):
    try:
        nm = re.sub(r"[^A-Za-z0-9_]", "", str(name or ""))
        if nm in _FILES:
            return _dumps({"ok": False, "error": "内置源不能删"})
        p = _custom_path(nm)
        if os.path.isfile(p):
            os.remove(p)
        pc = os.path.join(_DIRC or _DIR, "cms_" + nm + ".json")
        if os.path.isfile(pc):
            os.remove(pc)
        _SP.pop(nm, None)
        return _dumps({"ok": True})
    except Exception as e:
        return _dumps({"ok": False, "error": str(e)[:150]})


def _spider(name):
    sp = _SP.get(name)
    if sp is not None:
        return sp
    # TVBox json 里的「苹果CMS JSON API」站点：cms_<name>.json = {"__cms":"http://..."}
    cmsf = os.path.join(_DIRC or _DIR, "cms_" + name + ".json")
    if os.path.isfile(cmsf):
        try:
            d = json.loads(open(cmsf, "r", encoding="utf-8").read())
            sp = _CmsSpider(d.get("__cms") or d.get("api"))
            _SP[name] = sp
            return sp
        except Exception:
            pass
    if name in _FILES:
        path = os.path.join(_DIR, _FILES[name])
    else:
        path = _custom_path(name)
    spec = importlib.util.spec_from_file_location(name + "_src", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    sp = mod.Spider()
    try:
        sp.init("")
    except Exception:
        pass
    _SP[name] = sp
    return sp


def _dumps(o):
    return json.dumps(o, ensure_ascii=False)


def ping():
    out = {}
    for n in _FILES:
        try:
            h = _spider(n).homeContent(False)
            out[n] = len((h or {}).get("class") or [])
        except Exception as e:
            out[n] = "ERR " + str(e)[:100]
    return _dumps(out)


def home(name):
    try:
        h = _spider(name).homeContent(False) or {}
        return _dumps({"class": h.get("class") or []})
    except Exception as e:
        return _dumps({"error": str(e)[:150]})


def lst(name, tid, pg="1"):
    try:
        r = _spider(name).categoryContent(tid, str(pg), False, {}) or {}
        return _dumps({"list": r.get("list") or [], "pagecount": r.get("pagecount", 1)})
    except Exception as e:
        return _dumps({"error": str(e)[:150]})


def search(name, key):
    try:
        r = _spider(name).searchContent(key, False, "1") or {}
        return _dumps({"list": r.get("list") or []})
    except Exception as e:
        return _dumps({"error": str(e)[:150]})


def detail(name, vid):
    try:
        r = _spider(name).detailContent([vid]) or {}
        return _dumps({"list": (r.get("list") or [])[:1]})
    except Exception as e:
        return _dumps({"error": str(e)[:150]})


def play(name, flag, pid):
    try:
        r = _spider(name).playerContent(flag, pid, []) or {}
        return _dumps(r)
    except Exception as e:
        return _dumps({"error": str(e)[:150]})


# ---------------------------------------------------------------- 苹果CMS v10 JSON API 适配器
class _CmsSpider(object):
    """把 TVBox json 配置里的 type=1 站点（苹果CMS maccms JSON）当成 py 源用：
       {api}?ac=list / ac=videolist&t=分类&pg=页 / ac=videolist&wd=关键词 / ac=videolist&ids=ID"""

    def __init__(self, api):
        self.api = str(api or "").strip()
        self.ua = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36"

    def init(self, extend=""):
        return None

    def _get(self, params):
        import urllib.request
        import urllib.parse
        q = dict(params)
        sep = "&" if "?" in self.api else "?"
        url = self.api + sep + urllib.parse.urlencode(q)
        req = urllib.request.Request(url, headers={"User-Agent": self.ua, "Accept": "application/json,text/plain,*/*"})
        raw = urllib.request.urlopen(req, timeout=15).read()
        try:
            return json.loads(raw.decode("utf-8", "ignore"))
        except Exception:
            return json.loads(raw.decode("utf-8", "ignore").lstrip("\ufeff"))

    @staticmethod
    def _mk(it):
        return {
            "vod_id": it.get("vod_id"),
            "vod_name": it.get("vod_name") or "",
            "vod_pic": it.get("vod_pic") or "",
            "vod_remarks": it.get("vod_remarks") or "",
            "type_name": it.get("type_name") or "",
        }

    def homeContent(self, filter=False):
        d = self._get({"ac": "list"})
        cls = [{"type_id": c.get("type_id"), "type_name": c.get("type_name")} for c in (d.get("class") or [])]
        return {"class": cls}

    def categoryContent(self, tid, pg="1", filter=False, extend=None):
        d = self._get({"ac": "videolist", "t": tid, "pg": pg})
        lst = [self._mk(x) for x in (d.get("list") or [])]
        return {"list": lst, "pagecount": int(d.get("pagecount") or 1)}

    def searchContent(self, key, quick=False, pg="1"):
        d = self._get({"ac": "videolist", "wd": key, "pg": pg})
        return {"list": [self._mk(x) for x in (d.get("list") or [])]}

    def detailContent(self, array):
        vid = array[0] if array else ""
        d = self._get({"ac": "videolist", "ids": vid})
        lst = d.get("list") or []
        if not lst:
            return {"list": []}
        it = lst[0]
        return {"list": [{
            "vod_id": it.get("vod_id"),
            "vod_name": it.get("vod_name") or "",
            "vod_pic": it.get("vod_pic") or "",
            "vod_content": it.get("vod_content") or "",
            "vod_play_from": it.get("vod_play_from") or "",
            "vod_play_url": it.get("vod_play_url") or "",
        }]}

    def playerContent(self, flag, pid, vipFlags=None):
        p = str(pid or "").strip()
        if p.startswith("http"):
            return {"parse": 0, "url": p, "header": {"User-Agent": self.ua}}
        return {"parse": 0, "url": "", "msg": "没有可播放地址"}
