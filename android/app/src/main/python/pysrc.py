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
        except Exception:
            pass
    return _dumps(out)


def add(name, code, title=""):
    """保存用户添加的 py 爬虫（源码文本）"""
    try:
        nm = re.sub(r"[^A-Za-z0-9_]", "", str(name or ""))[:24] or "my_src"
        if not code or "def " not in code and "class " not in code:
            return _dumps({"ok": False, "error": "文件内容不像 py 爬虫源码"})
        if not _DIRC:
            return _dumps({"ok": False, "error": "no dir"})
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
        _SP.pop(nm, None)
        return _dumps({"ok": True})
    except Exception as e:
        return _dumps({"ok": False, "error": str(e)[:150]})


def _spider(name):
    sp = _SP.get(name)
    if sp is not None:
        return sp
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
