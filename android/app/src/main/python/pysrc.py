# -*- coding: utf-8 -*-
"""APK 内置 py 源桥接：把 TVBox 风格的 py 爬虫（junso=盘搜免登 / pomo=4K原盘）在手机上跑。
   由 MainActivity 的 PySrc JS 桥调用，返回 JSON 字符串。"""
import json
import os
import importlib.util

_DIR = os.path.dirname(os.path.abspath(__file__))
_FILES = {"junso": "junso.py", "pomo": "pomo.py"}
_SP = {}


def _spider(name):
    sp = _SP.get(name)
    if sp is not None:
        return sp
    path = os.path.join(_DIR, _FILES[name])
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
