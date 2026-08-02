#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Codex 文件管理器 —— 读取并修改 ~/.codex 下的主要文件与会话。"""
import os
import io
import json
import time
import shutil
import datetime
import threading
import tempfile
import base64
import re
from pathlib import Path
from flask import Flask, request, jsonify, send_from_directory, send_file, Response

from pygments import highlight as pyg_highlight
from pygments.lexers import get_lexer_for_filename, guess_lexer, TextLexer
from pygments.formatters import HtmlFormatter

CODEX_ROOT = Path(os.environ.get("CODEX_ROOT", Path.home() / ".codex")).resolve()

# 视为文本可编辑的扩展名
TEXT_EXTS = {
    ".md", ".txt", ".toml", ".json", ".jsonl", ".yaml", ".yml", ".py",
    ".js", ".ts", ".sh", ".ini", ".cfg", ".conf", ".env", ".log",
    ".xml", ".html", ".css", ".csv", ".bak", ".bat", ".ps1", ".rs",
    ".go", ".c", ".h", ".cpp", ".java", ".rb", ".sql", ".map", "",
}
# 不进入的目录（体积大 / 无编辑意义）
SKIP_DIRS = {"cache", ".tmp", "runtime", "vendor_imports"}
MAX_EDIT_BYTES = 8 * 1024 * 1024  # 超过只读

app = Flask(__name__, static_folder="static", static_url_path="")
_FMT = HtmlFormatter(nowrap=True, cssclass="hl")
_path_locks = {}
_path_locks_guard = threading.Lock()


@app.errorhandler(UnicodeDecodeError)
def handle_unicode_error(_error):
    return jsonify({"error": "文件不是有效的 UTF-8 文本"}), 400


@app.errorhandler(OSError)
def handle_os_error(error):
    return jsonify({"error": f"文件操作失败: {error}"}), 500

# 预览返回给前端显示的字符数（码点）。只用于“显示”，不再承担搜索：
# 搜索改由服务端在完整原文里进行（见 /api/session/search），因此再大的记录
# （如上百万字符的 base64 图片）也能被搜到，且响应体保持很小。
PREVIEW_SHOW_CHARS = 1000

# ---------- 心跳看门狗：页面定时 ping，长时间无 ping 则自动退出 ----------
# 由环境变量 CXTEXT_AUTOCLOSE=1 开启（一键启动器会设置）；直接 python app.py 调试时不开启。
_AUTOCLOSE = os.environ.get("CXTEXT_AUTOCLOSE") == "1"
_PING_TIMEOUT = float(os.environ.get("CXTEXT_PING_TIMEOUT", "90"))  # 秒，兼容后台标签页定时器节流
_last_ping = time.time()
_ping_lock = threading.Lock()
_seen_ping = False  # 收到过首个 ping 后才开始计时，避免浏览器还没打开就退出


def _watchdog():
    while True:
        time.sleep(3)
        with _ping_lock:
            seen = _seen_ping
            idle = time.time() - _last_ping
        if seen and idle > _PING_TIMEOUT:
            os._exit(0)  # 所有页面已关闭，直接退出进程

# VSCode「Dark+」配色，映射到 Pygments 的 token class。
# 说明：.hl 为高亮容器，内部 span 的 class 是 Pygments 短名（k=keyword 等）。
VSCODE_DARK_CSS = """
.hl { color: #d4d4d4; }
.hl .c, .hl .c1, .hl .cm, .hl .cs, .hl .cp, .hl .cpf, .hl .ch { color: #6a9955; font-style: italic; }
.hl .k, .hl .kd, .hl .kn, .hl .kr, .hl .kp { color: #569cd6; }
.hl .kc { color: #569cd6; }
.hl .kt { color: #4ec9b0; }
.hl .o, .hl .p { color: #d4d4d4; }
.hl .ow { color: #569cd6; }
.hl .s, .hl .s1, .hl .s2, .hl .sb, .hl .sc, .hl .sh, .hl .si, .hl .sx, .hl .dl, .hl .sd { color: #ce9178; }
.hl .se { color: #d7ba7d; }
.hl .sr { color: #d16969; }
.hl .ss { color: #ce9178; }
.hl .m, .hl .mi, .hl .mf, .hl .mh, .hl .mo, .hl .mb, .hl .il { color: #b5cea8; }
.hl .nb, .hl .bp { color: #dcdcaa; }
.hl .nf, .hl .fm { color: #dcdcaa; }
.hl .nc, .hl .nn { color: #4ec9b0; }
.hl .ne { color: #4ec9b0; }
.hl .nd { color: #dcdcaa; }
.hl .no { color: #4fc1ff; }
.hl .nv, .hl .vc, .hl .vg, .hl .vi, .hl .vm { color: #9cdcfe; }
.hl .na { color: #9cdcfe; }
.hl .nt { color: #569cd6; }
.hl .nl { color: #c8c8c8; }
.hl .nx { color: #dcdcaa; }
.hl .gh, .hl .gu { color: #569cd6; font-weight: bold; }
.hl .gs { font-weight: bold; }
.hl .ge { font-style: italic; }
.hl .gd { color: #ce9178; }
.hl .gi { color: #b5cea8; }
.hl .err { color: #f44747; }
.hl .w { color: inherit; }
"""


def safe_path(rel: str) -> Path:
    """把相对路径解析为 CODEX_ROOT 下的绝对路径，阻止越界访问。"""
    if not isinstance(rel, str):
        raise ValueError("路径无效")
    rel = (rel or "").replace("\\", "/").lstrip("/")
    p = (CODEX_ROOT / rel).resolve()
    if p != CODEX_ROOT and CODEX_ROOT not in p.parents:
        raise ValueError("路径越界")
    return p


def rel_of(p: Path) -> str:
    return str(p.relative_to(CODEX_ROOT)).replace("\\", "/")


def is_text_file(p: Path) -> bool:
    return p.suffix.lower() in TEXT_EXTS


def path_lock(p: Path):
    """返回某个文件路径对应的进程内互斥锁。"""
    key = str(p.resolve())
    with _path_locks_guard:
        return _path_locks.setdefault(key, threading.RLock())


def json_body():
    """读取 JSON 对象请求体；非对象或无效 JSON 返回 None。"""
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else None


def safe_child(base: Path, name: str) -> Path:
    """在 base 下构造单层子路径，拒绝绝对路径、分隔符与 . / ..。"""
    if not isinstance(name, str):
        raise ValueError("名称无效")
    name = name.strip()
    if not name or name in (".", "..") or "/" in name or "\\" in name or "\x00" in name:
        raise ValueError("名称无效")
    target = (base / name).resolve()
    if target.parent != base.resolve():
        raise ValueError("名称无效")
    if target != CODEX_ROOT and CODEX_ROOT not in target.parents:
        raise ValueError("路径越界")
    return target


def atomic_write_text(p: Path, content: str):
    """在同目录写临时文件后原子替换，避免中断时留下半文件。"""
    p.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{p.name}.", suffix=".tmp", dir=str(p.parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        if p.exists():
            shutil.copymode(p, tmp)
        os.replace(tmp, p)
    finally:
        if tmp.exists():
            tmp.unlink()


def file_signature(p: Path):
    st = p.stat()
    return st.st_mtime_ns, st.st_size


class FileChangedError(Exception):
    pass


def backup_file(p: Path) -> str:
    """保存前生成时间戳备份，返回备份文件名。"""
    if not p.exists() or not p.is_file():
        return ""
    ts = datetime.datetime.now().strftime("%Y%m%d%H%M%S%f")
    fd, bak_name = tempfile.mkstemp(prefix=f"{p.name}.{ts}.", suffix=".bak", dir=str(p.parent))
    os.close(fd)
    bak = Path(bak_name)
    try:
        shutil.copy2(p, bak)
        return bak.name
    except Exception:
        bak.unlink(missing_ok=True)
        raise


def backup_and_write(p: Path, content: str, expected_signature=None) -> str:
    """确认文件未被外部修改后备份并原子写入。"""
    if expected_signature is not None and file_signature(p) != expected_signature:
        raise FileChangedError
    bak = backup_file(p)
    if expected_signature is not None and file_signature(p) != expected_signature:
        if bak:
            p.with_name(bak).unlink(missing_ok=True)
        raise FileChangedError
    atomic_write_text(p, content)
    return bak


def write_selection_backup(p: Path, content: str, count: int) -> str:
    ts = datetime.datetime.now().strftime("%Y%m%d%H%M%S%f")
    fd, bak_name = tempfile.mkstemp(
        prefix=f"{p.name}.sel{count}.{ts}.", suffix=".bak", dir=str(p.parent)
    )
    bak = Path(bak_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        return bak.name
    except Exception:
        bak.unlink(missing_ok=True)
        raise


def highlight_html(text: str, filename: str) -> str:
    """按文件名选择词法器，输出带 TextMate 风格作用域 class 的 HTML。"""
    try:
        lexer = get_lexer_for_filename(filename, stripnl=False, stripall=False)
    except Exception:
        try:
            lexer = guess_lexer(text)
        except Exception:
            lexer = TextLexer(stripnl=False)
    return pyg_highlight(text, lexer, _FMT)


@app.route("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.route("/api/root")
def api_root():
    return jsonify({"root": str(CODEX_ROOT), "exists": CODEX_ROOT.exists()})


@app.route("/api/ping", methods=["GET", "POST"])
def api_ping():
    """页面心跳：更新最后活跃时间。看门狗据此判断是否所有页面已关闭。"""
    global _last_ping, _seen_ping
    with _ping_lock:
        _last_ping = time.time()
        _seen_ping = True
    return jsonify({"ok": True})


@app.route("/api/hlcss")
def api_hlcss():
    return Response(VSCODE_DARK_CSS, mimetype="text/css")


@app.route("/api/tree")
def api_tree():
    """列出某目录下的直接子项（懒加载）。"""
    rel = request.args.get("path", "")
    try:
        base = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    if not base.exists() or not base.is_dir():
        return jsonify({"error": "目录不存在"}), 404
    items = []
    for entry in sorted(base.iterdir(), key=lambda x: (x.is_file(), x.name.lower())):
        try:
            st = entry.stat()
        except OSError:
            continue
        r = rel_of(entry)
        is_dir = entry.is_dir()
        items.append({
            "name": entry.name,
            "path": r,
            "dir": is_dir,
            "size": st.st_size,
            "mtime": st.st_mtime,
            "skip": is_dir and entry.name in SKIP_DIRS,
            "text": (not is_dir) and is_text_file(entry),
            "session": (not is_dir) and entry.suffix.lower() == ".jsonl"
                       and "sessions" in r.split("/"),
        })
    return jsonify({"path": rel, "items": items})


@app.route("/api/shortcuts")
def api_shortcuts():
    """一键入口：会话（按年/月/日）、skills、prompts、rules、hooks、配置等。"""
    out = {"sessions": [], "folders": [], "files": []}
    sess = CODEX_ROOT / "sessions"
    if sess.is_dir():
        for year in sorted([d for d in sess.iterdir() if d.is_dir()]):
            ynode = {"name": year.name, "path": rel_of(year), "months": []}
            for month in sorted([d for d in year.iterdir() if d.is_dir()]):
                mnode = {"name": month.name, "path": rel_of(month), "days": []}
                for day in sorted([d for d in month.iterdir() if d.is_dir()]):
                    cnt = len(list(day.glob("*.jsonl")))
                    mnode["days"].append({"name": day.name, "path": rel_of(day),
                                          "count": cnt})
                ynode["months"].append(mnode)
            out["sessions"].append(ynode)
    for name in ("skills", "prompts", "rules", "hooks", "workflows",
                 "computer-use", "visualizations", "plugins"):
        d = CODEX_ROOT / name
        if d.is_dir():
            out["folders"].append({"name": name, "path": rel_of(d)})
    for name in ("AGENTS.md", "config.toml", "hooks.json", "auth.json",
                 "session_index.jsonl", ".codex-global-state.json"):
        f = CODEX_ROOT / name
        if f.is_file():
            out["files"].append({"name": name, "path": rel_of(f)})
    return jsonify(out)


@app.route("/api/file")
def api_file():
    """读取文本文件内容，附带语法高亮 HTML。"""
    rel = request.args.get("path", "")
    try:
        p = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    if not p.exists() or not p.is_file():
        return jsonify({"error": "文件不存在"}), 404
    st = p.stat()
    if st.st_size > MAX_EDIT_BYTES:
        return jsonify({"error": f"文件过大({st.st_size}字节)，仅支持查看小于8MB的文本文件",
                        "size": st.st_size, "readonly": True})
    try:
        content = p.read_text(encoding="utf-8")
    except (UnicodeDecodeError, ValueError):
        return jsonify({"error": "非 UTF-8 文本（可能是二进制/数据库文件），无法安全编辑",
                        "size": st.st_size, "readonly": True})
    return jsonify({"path": rel, "content": content, "size": st.st_size,
                    "mtime": st.st_mtime, "mtime_ns": str(st.st_mtime_ns),
                    "html": highlight_html(content, p.name)})


@app.route("/api/highlight", methods=["POST"])
def api_highlight():
    """对给定文本按文件名重新高亮（编辑时实时预览用）。"""
    data = json_body()
    if data is None:
        return jsonify({"error": "请求体必须是 JSON 对象"}), 400
    content = data.get("content", "")
    name = data.get("name", "x.txt")
    if not isinstance(content, str) or not isinstance(name, str):
        return jsonify({"error": "内容或文件名无效"}), 400
    if len(content.encode("utf-8")) > MAX_EDIT_BYTES:
        return jsonify({"error": "高亮内容超过 8MB"}), 413
    return jsonify({"html": highlight_html(content, name)})


@app.route("/api/file", methods=["POST"])
def api_file_save():
    """保存文本文件（先备份）。"""
    data = json_body()
    if data is None:
        return jsonify({"error": "请求体必须是 JSON 对象"}), 400
    rel = data.get("path", "")
    content = data.get("content", "")
    expected_mtime_ns = data.get("expectedMtimeNs")
    if not isinstance(content, str):
        return jsonify({"error": "文件内容必须是字符串"}), 400
    if len(content.encode("utf-8")) > MAX_EDIT_BYTES:
        return jsonify({"error": "文件超过 8MB，拒绝保存"}), 413
    try:
        p = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    with path_lock(p):
        if p.exists() and not p.is_file():
            return jsonify({"error": "目标不是文件"}), 400
        if p.exists() and expected_mtime_ns is not None:
            try:
                expected_mtime_ns = int(expected_mtime_ns)
            except (TypeError, ValueError):
                return jsonify({"error": "文件版本无效"}), 400
            if p.stat().st_mtime_ns != expected_mtime_ns:
                return jsonify({"error": "文件已被其他程序修改，请重新打开后再保存", "conflict": True}), 409
        bak = backup_file(p)
        atomic_write_text(p, content)
        st = p.stat()
    return jsonify({"ok": True, "backup": bak, "size": st.st_size,
                    "mtime": st.st_mtime, "mtime_ns": str(st.st_mtime_ns)})


# ---------- 文件系统操作（右键菜单） ----------

@app.route("/api/fs", methods=["POST"])
def api_fs():
    """重命名 / 删除 / 新建文件 / 新建文件夹。"""
    data = json_body()
    if data is None:
        return jsonify({"error": "请求体必须是 JSON 对象"}), 400
    op = data.get("op")
    try:
        p = safe_path(data.get("path", ""))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    try:
        if op == "delete":
            if p == CODEX_ROOT:
                return jsonify({"error": "不能删除 Codex 根目录"}), 400
            if not p.exists():
                return jsonify({"error": "不存在"}), 404
            if p.is_dir():
                shutil.rmtree(p)
            else:
                p.unlink()
            return jsonify({"ok": True})
        if op == "rename":
            if p == CODEX_ROOT:
                return jsonify({"error": "不能重命名 Codex 根目录"}), 400
            if not p.exists():
                return jsonify({"error": "不存在"}), 404
            try:
                target = safe_child(p.parent, data.get("newName", ""))
            except ValueError as e:
                return jsonify({"error": str(e)}), 400
            if target.exists():
                return jsonify({"error": "目标已存在"}), 400
            p.rename(target)
            return jsonify({"ok": True, "path": rel_of(target)})
        if op == "newfile":
            base = p if p.is_dir() else p.parent
            if not base.exists() or not base.is_dir():
                return jsonify({"error": "父目录不存在"}), 404
            try:
                target = safe_child(base, data.get("name", ""))
            except ValueError as e:
                return jsonify({"error": str(e)}), 400
            if target.exists():
                return jsonify({"error": "已存在"}), 400
            with target.open("x", encoding="utf-8"):
                pass
            return jsonify({"ok": True, "path": rel_of(target)})
        if op == "newdir":
            base = p if p.is_dir() else p.parent
            if not base.exists() or not base.is_dir():
                return jsonify({"error": "父目录不存在"}), 404
            try:
                target = safe_child(base, data.get("name", ""))
            except ValueError as e:
                return jsonify({"error": str(e)}), 400
            if target.exists():
                return jsonify({"error": "已存在"}), 400
            target.mkdir()
            return jsonify({"ok": True, "path": rel_of(target)})
        return jsonify({"error": "未知操作"}), 400
    except FileExistsError:
        return jsonify({"error": "目标已存在"}), 400
    except OSError as e:
        return jsonify({"error": str(e)}), 500


# ---------- 会话（JSONL）结构化查看 / 修改 ----------

def _text_value(value) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False)
    return str(value)


def _summ(payload: dict, typ: str) -> str:
    """生成每条记录的预览文本。"""
    sub = payload.get("type")
    if sub == "message":
        parts = []
        c = payload.get("content")
        if isinstance(c, list):
            for seg in c:
                if isinstance(seg, dict):
                    parts.append(_text_value(seg.get("text") or seg.get("input_text")
                                             or seg.get("output_text")))
                elif isinstance(seg, str):
                    parts.append(seg)
        elif isinstance(c, str):
            parts.append(c)
        return "\n".join([x for x in parts if x])
    if sub == "reasoning":
        s = payload.get("summary") or payload.get("content") or ""
        if isinstance(s, list):
            s = " ".join(json.dumps(x, ensure_ascii=False) if not isinstance(x, str)
                         else x for x in s)
        return str(s)
    if sub == "function_call":
        return f"{payload.get('name','')}  {payload.get('arguments','')}"
    if sub == "function_call_output":
        out = payload.get("output", "")
        if isinstance(out, (dict, list)):
            out = json.dumps(out, ensure_ascii=False)
        return str(out)
    if sub == "image_generation_call":
        status = _text_value(payload.get("status", ""))
        return "图像生成" + (f" · {status}" if status else "")
    return json.dumps(payload, ensure_ascii=False)


def _read_jsonl_record(p: Path, lineno: int):
    if lineno < 0:
        return None, None
    with io.open(p, encoding="utf-8") as f:
        for current, line in enumerate(f):
            if current == lineno:
                raw = line.rstrip("\r\n")
                try:
                    return raw, json.loads(raw)
                except json.JSONDecodeError:
                    return raw, None
    return None, None


def _image_sources(payload: dict):
    """按稳定顺序提取记录中的图片来源，供时间线描述和图片端点共用。"""
    sources = []
    blocks = []
    for key in ("content", "output"):
        value = payload.get(key)
        if isinstance(value, list):
            blocks.extend(value)
    for seg in blocks:
            if not isinstance(seg, dict) or seg.get("type") not in ("input_image", "output_image"):
                continue
            url = seg.get("image_url") or seg.get("url")
            if isinstance(url, str) and url.startswith("data:image/"):
                sources.append({"kind": "data", "value": url})
    for value in payload.get("images", []) if isinstance(payload.get("images"), list) else []:
        if isinstance(value, str) and value.startswith("data:image/"):
            sources.append({"kind": "data", "value": value})
    for value in payload.get("local_images", []) if isinstance(payload.get("local_images"), list) else []:
        if isinstance(value, str):
            sources.append({"kind": "local", "value": value})
    if payload.get("type") == "image_generation_call":
        result = payload.get("result")
        if isinstance(result, str) and result:
            sources.append({"kind": "base64", "value": result})
    for text in _payload_text_values(payload):
        for match in _DATA_IMAGE_RE.finditer(text):
            sources.append({"kind": "data", "value": match.group(0)})
        without_data_urls = _DATA_IMAGE_RE.sub("", text)
        for match in _RAW_IMAGE_RE.finditer(without_data_urls):
            sources.append({"kind": "base64", "value": match.group(0)})
    return sources


def _image_descriptors(payload: dict, lineno: int):
    return [{"line": lineno, "index": index} for index, _source in enumerate(_image_sources(payload))]


_DATA_IMAGE_RE = re.compile(
    r"data:image/(?:png|jpe?g|gif|webp|bmp);base64,[A-Za-z0-9+/=]+", re.IGNORECASE
)
_RAW_IMAGE_RE = re.compile(
    r"(?<![A-Za-z0-9+/])(?:iVBORw0KGgo|/9j/|R0lGOD|UklGR)[A-Za-z0-9+/=]{120,}"
)


def _payload_text_values(payload: dict):
    values = []
    for key in ("text", "message", "summary", "stdout", "stderr", "arguments"):
        value = payload.get(key)
        if isinstance(value, str):
            values.append(value)
    output = payload.get("output")
    if isinstance(output, str):
        values.append(output)
    for key in ("content", "output"):
        blocks = payload.get(key)
        if not isinstance(blocks, list):
            continue
        for block in blocks:
            if not isinstance(block, dict):
                continue
            for text_key in ("text", "input_text", "output_text"):
                value = block.get(text_key)
                if isinstance(value, str):
                    values.append(value)
    return values


def _clean_inline_images(text: str):
    text = _DATA_IMAGE_RE.sub("[图片]", text)
    return _RAW_IMAGE_RE.sub("[图片]", text)


def _with_image_labels(text: str, images: list):
    """让结构化图片也在纯文本时间线中留下可见标记。"""
    text = _clean_inline_images(text)
    missing = max(0, len(images) - text.count("[图片]"))
    if missing:
        labels = " ".join("[图片]" for _ in range(missing))
        text = f"{text}\n{labels}" if text else labels
    return text


def _conversation_text(payload: dict, typ: str):
    sub = payload.get("type")
    if sub in ("message", "reasoning", "function_call", "image_generation_call"):
        return _summ(payload, typ)
    for key in ("text", "message", "summary", "query", "stdout", "stderr", "arguments"):
        value = payload.get(key)
        if isinstance(value, str) and value:
            return value
    output = payload.get("output")
    if isinstance(output, str):
        return output
    if isinstance(output, list):
        parts = []
        for block in output:
            if isinstance(block, dict):
                if block.get("type") in ("input_image", "output_image"):
                    value = "[图片]"
                else:
                    value = _text_value(block.get("text") or block.get("output_text")
                                        or block.get("input_text"))
            else:
                value = _text_value(block)
            parts.append(value)
        return "\n".join(parts)
    safe_payload = {}
    for key, value in payload.items():
        if key in ("result", "encrypted_content") and isinstance(value, str) and len(value) > 4096:
            safe_payload[key] = f"[{len(value)} 字符数据已省略]"
        else:
            safe_payload[key] = value
    return json.dumps(safe_payload, ensure_ascii=False)


def _conversation_preview(payload: dict, typ: str, limit=600):
    text = _clean_inline_images(_conversation_text(payload, typ))
    return text[:limit], len(text)


def _set_conversation_text(record: dict, new_text: str):
    """更新一条时间线记录最符合其结构的可读文本字段。"""
    typ = _text_value(record.get("type", ""))
    payload = record.get("payload")
    if not isinstance(payload, dict):
        payload = {}
        record["payload"] = payload
    sub = _text_value(payload.get("type", ""))

    if typ == "event_msg" and sub in ("user_message", "agent_message"):
        payload["message"] = new_text
        return

    if sub == "message":
        content = payload.get("content")
        if isinstance(content, str):
            payload["content"] = new_text
            return
        if not isinstance(content, list):
            content = []
            payload["content"] = content
        text_blocks = []
        for block in content:
            if not isinstance(block, dict):
                continue
            for key in ("text", "input_text", "output_text"):
                if key in block:
                    text_blocks.append((block, key))
                    break
        if text_blocks:
            text_blocks[0][0][text_blocks[0][1]] = new_text
            for block, key in text_blocks[1:]:
                block[key] = ""
        else:
            block_type = "output_text" if payload.get("role") == "assistant" else "input_text"
            content.append({"type": block_type, "text": new_text})
        return

    if sub == "reasoning":
        payload["summary"] = new_text
        return
    if sub == "function_call":
        payload["arguments"] = new_text
        return
    if sub == "function_call_output":
        payload["output"] = new_text
        return
    if sub == "image_generation_call":
        payload["status"] = new_text
        return

    for key in ("text", "message", "summary", "query", "stdout", "stderr", "arguments"):
        if isinstance(payload.get(key), str):
            payload[key] = new_text
            return
    if isinstance(payload.get("output"), str):
        payload["output"] = new_text
        return
    payload["text"] = new_text


def _row_of(lineno: int, raw: str):
    """把一行原文构建成前端表格所需的行对象（与 /api/session 完全一致）。

    供 /api/session 逐行构建，也供 field/raw 修改后返回“补丁行”，让前端就地
    更新单行而无需整页重载（避免大会话编辑后卡顿、丢失滚动位置）。
    """
    try:
        o = json.loads(raw)
    except json.JSONDecodeError:
        return {"line": lineno, "rtype": "invalid", "role": "", "name": "",
                "ts": "", "shown": raw[:PREVIEW_SHOW_CHARS], "plen": len(raw)}
    if not isinstance(o, dict):
        return {"line": lineno, "rtype": "invalid", "role": "", "name": "",
                "ts": "", "shown": raw[:PREVIEW_SHOW_CHARS], "plen": len(raw)}
    typ = o.get("type")
    payload = o.get("payload", {}) if isinstance(o.get("payload"), dict) else {}
    summ = _summ(payload, typ)
    return {
        "line": lineno,
        "rtype": _text_value(payload.get("type") or typ),
        "role": _text_value(payload.get("role", "")),
        "name": _text_value(payload.get("name", "")),
        "ts": _text_value(o.get("timestamp", "")),
        "shown": summ[:PREVIEW_SHOW_CHARS],
        "plen": len(summ),
    }


@app.route("/api/session")
def api_session():
    """把会话 JSONL 解析成记录列表（分页，支持超大文件）。

    查询参数：offset（起始行号，默认0）、limit（返回条数，默认800，最大5000）。
    单次扫描全文：统计总条数、捕获 session_meta，只为窗口内的行构建预览，
    因此 80MB+ 的会话也不会把整份内容塞进一个 JSON 响应或浏览器 DOM。
    """
    rel = request.args.get("path", "")
    try:
        offset = max(0, int(request.args.get("offset", 0)))
    except (TypeError, ValueError):
        offset = 0
    try:
        limit = int(request.args.get("limit", 800))
    except (TypeError, ValueError):
        limit = 800
    limit = max(1, min(limit, 5000))
    try:
        p = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    if not p.exists() or not p.is_file():
        return jsonify({"error": "文件不存在"}), 404
    meta = {}
    rows = []
    total = 0  # 有效（非空）记录条数
    end = offset + limit
    with io.open(p, encoding="utf-8") as f:
        for lineno, line in enumerate(f):
            raw = line.rstrip("\n")
            if not raw.strip():
                continue
            idx = total  # 该记录在“有效记录”序列中的序号
            total += 1
            try:
                o = json.loads(raw)
            except json.JSONDecodeError:
                if offset <= idx < end:
                    rows.append({"line": lineno, "rtype": "invalid", "role": "",
                                 "index": idx, "ts": "", "shown": raw[:PREVIEW_SHOW_CHARS],
                                 "plen": len(raw)})
                continue
            if not isinstance(o, dict):
                if offset <= idx < end:
                    rows.append({"line": lineno, "rtype": "invalid", "role": "",
                                 "index": idx, "ts": "", "shown": raw[:PREVIEW_SHOW_CHARS],
                                 "plen": len(raw)})
                continue
            typ = o.get("type")
            payload = o.get("payload", {}) if isinstance(o.get("payload"), dict) else {}
            ts = o.get("timestamp", "")
            if typ == "session_meta" and not meta:
                meta = {"session_id": payload.get("session_id"),
                        "cwd": payload.get("cwd"),
                        "originator": payload.get("originator"),
                        "cli_version": payload.get("cli_version"),
                        "timestamp": payload.get("timestamp")}
            if offset <= idx < end:
                sub = _text_value(payload.get("type") or typ)
                summ = _summ(payload, typ)
                plen = len(summ)  # 真实字符数（码点），供“省略 N 字符”标注
                rows.append({
                    "line": lineno, "index": idx,
                    "rtype": sub,
                    "role": _text_value(payload.get("role", "")),
                    "name": _text_value(payload.get("name", "")),
                    "ts": _text_value(ts),
                    "shown": summ[:PREVIEW_SHOW_CHARS],  # 仅显示用的前段
                    "plen": plen,                        # 全文真实长度
                })
    return jsonify({"path": rel, "meta": meta, "rows": rows,
                    "total": total, "offset": offset, "limit": limit})


@app.route("/api/session/search", methods=["POST"])
def api_session_search():
    """在完整原文里统计每条记录的命中次数（不受预览截断影响）。

    JSON 参数：path、q（查询串，忽略大小写）、offset、limit（与当前页一致的窗口）。
    返回 {counts: {line: 命中次数}, total: 窗口内总命中}。因为在服务端对整份
    summary（含被省略/超大 base64 等）扫描，所以任意大小的内容都能搜到。
    """
    data = json_body()
    if data is None:
        return jsonify({"error": "请求体必须是 JSON 对象"}), 400
    rel = data.get("path", "")
    q = data.get("q", "")
    if not isinstance(q, str):
        return jsonify({"error": "搜索内容必须是字符串"}), 400
    try:
        offset = max(0, int(data.get("offset", 0)))
        limit = max(1, min(int(data.get("limit", 800)), 5000))
    except (TypeError, ValueError):
        offset, limit = 0, 800
    try:
        p = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    if not p.exists() or not p.is_file():
        return jsonify({"error": "文件不存在"}), 404
    if not q:
        return jsonify({"counts": {}, "total": 0, "matches": [], "matched_rows": 0})
    lq = q.lower()
    counts = {}
    matches = []
    total = 0
    idx = -1
    end = offset + limit
    with io.open(p, encoding="utf-8") as f:
        for lineno, line in enumerate(f):
            raw = line.rstrip("\n")
            if not raw.strip():
                continue
            idx += 1
            try:
                o = json.loads(raw)
                if isinstance(o, dict):
                    payload = o.get("payload", {}) if isinstance(o.get("payload"), dict) else {}
                    text = _summ(payload, o.get("type"))
                else:
                    text = raw
            except json.JSONDecodeError:
                text = raw
            c = text.lower().count(lq)
            if c:
                matches.append({"index": idx, "line": lineno, "count": c})
                if offset <= idx < end:
                    counts[lineno] = c
                total += c
    return jsonify({"counts": counts, "total": total, "matches": matches,
                    "matched_rows": len(matches)})


@app.route("/api/session/field", methods=["POST"])
def api_session_field():
    """就地修改某行的单个字段：timestamp / type / role（先备份）。

    - timestamp → 顶层 o["timestamp"]
    - type      → payload["type"]（无 payload 时退回顶层 o["type"]）
    - role      → payload["role"]
    """
    data = json_body()
    if data is None:
        return jsonify({"error": "请求体必须是 JSON 对象"}), 400
    rel = data.get("path", "")
    lineno = data.get("line")
    field = data.get("field", "")
    value = data.get("value", "")
    if field not in ("timestamp", "type", "role"):
        return jsonify({"error": "字段不可改"}), 400
    if not isinstance(value, str):
        return jsonify({"error": "字段值必须是字符串"}), 400
    try:
        p = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    with path_lock(p):
        if not p.exists() or not p.is_file():
            return jsonify({"error": "文件不存在"}), 404
        signature = file_signature(p)
        lines = p.read_text(encoding="utf-8").splitlines()
        if not isinstance(lineno, int) or isinstance(lineno, bool) or lineno < 0 or lineno >= len(lines):
            return jsonify({"error": "行号无效"}), 400
        try:
            o = json.loads(lines[lineno])
        except json.JSONDecodeError:
            return jsonify({"error": "该行不是有效 JSON"}), 400
        if not isinstance(o, dict):
            return jsonify({"error": "该行 JSON 不是对象"}), 400
        if field == "timestamp":
            o["timestamp"] = value
        elif field == "type":
            if isinstance(o.get("payload"), dict):
                o["payload"]["type"] = value
            else:
                o["type"] = value
        elif field == "role":
            if not isinstance(o.get("payload"), dict):
                o["payload"] = {}
            o["payload"]["role"] = value
        lines[lineno] = json.dumps(o, ensure_ascii=False)
        try:
            bak = backup_and_write(p, "\n".join(lines) + "\n", signature)
        except FileChangedError:
            return jsonify({"error": "会话文件正在被其他程序修改，请重试", "conflict": True}), 409
    return jsonify({"ok": True, "backup": bak, "row": _row_of(lineno, lines[lineno])})


@app.route("/api/session/line")
def api_session_line():
    """取某一行的完整原始 JSON 与其可编辑文本块。"""
    rel = request.args.get("path", "")
    try:
        lineno = int(request.args.get("line", -1))
    except (TypeError, ValueError):
        return jsonify({"error": "行号无效"}), 400
    try:
        p = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    if not p.exists() or not p.is_file():
        return jsonify({"error": "文件不存在"}), 404
    if lineno < 0:
        return jsonify({"error": "行号无效"}), 400
    raw, parsed = _read_jsonl_record(p, lineno)
    if raw is None:
        return jsonify({"error": "行号无效"}), 400
    blocks = []
    summary = raw
    try:
        o = parsed
        payload = o.get("payload", {}) if isinstance(o, dict) else {}
        if isinstance(o, dict) and isinstance(payload, dict):
            summary = _summ(payload, o.get("type"))
        content = payload.get("content") if isinstance(payload, dict) else None
        if isinstance(content, list):
            for i, seg in enumerate(content):
                if isinstance(seg, dict):
                    blocks.append({"idx": i, "ctype": _text_value(seg.get("type", "")),
                                   "text": _text_value(seg.get("text") or seg.get("input_text")
                                                       or seg.get("output_text"))})
    except (AttributeError, TypeError):
        pass
    return jsonify({"raw": raw, "summary": summary, "blocks": blocks})


@app.route("/api/session/edit", methods=["POST"])
def api_session_edit():
    """按块修改某行 message 的文本（先备份）。"""
    data = json_body()
    if data is None:
        return jsonify({"error": "请求体必须是 JSON 对象"}), 400
    rel = data.get("path", "")
    lineno = data.get("line")
    block = data.get("block")
    new_text = data.get("text", "")
    if not isinstance(new_text, str):
        return jsonify({"error": "文本必须是字符串"}), 400
    try:
        p = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    with path_lock(p):
        if not p.exists() or not p.is_file():
            return jsonify({"error": "文件不存在"}), 404
        signature = file_signature(p)
        lines = p.read_text(encoding="utf-8").splitlines()
        if not isinstance(lineno, int) or isinstance(lineno, bool) or lineno < 0 or lineno >= len(lines):
            return jsonify({"error": "行号无效"}), 400
        try:
            o = json.loads(lines[lineno])
        except json.JSONDecodeError:
            return jsonify({"error": "该行不是有效 JSON"}), 400
        if not isinstance(o, dict):
            return jsonify({"error": "该行 JSON 不是对象"}), 400
        payload = o.get("payload", {})
        if not isinstance(payload, dict):
            return jsonify({"error": "该行无有效 payload"}), 400
        content = payload.get("content")
        if isinstance(content, list) and isinstance(block, int) and not isinstance(block, bool) \
                and 0 <= block < len(content) \
                and isinstance(content[block], dict):
            for key in ("text", "input_text", "output_text"):
                if key in content[block]:
                    content[block][key] = new_text
                    break
            else:
                content[block]["text"] = new_text
        else:
            return jsonify({"error": "该行无可编辑文本块"}), 400
        o["payload"] = payload
        lines[lineno] = json.dumps(o, ensure_ascii=False)
        try:
            bak = backup_and_write(p, "\n".join(lines) + "\n", signature)
        except FileChangedError:
            return jsonify({"error": "会话文件正在被其他程序修改，请重试", "conflict": True}), 409
    return jsonify({"ok": True, "backup": bak})


@app.route("/api/session/text")
def api_session_text():
    """按需返回某条记录的完整可读文本，不携带原始 JSON 或内联图片数据。"""
    rel = request.args.get("path", "")
    try:
        lineno = int(request.args.get("line", -1))
        p = safe_path(rel)
    except (TypeError, ValueError) as e:
        return jsonify({"error": str(e) or "参数无效"}), 400
    if not p.exists() or not p.is_file() or lineno < 0:
        return jsonify({"error": "记录不存在"}), 404
    raw, record = _read_jsonl_record(p, lineno)
    if raw is None:
        return jsonify({"error": "记录不存在"}), 404
    if not isinstance(record, dict):
        return jsonify({"text": raw})
    payload = record.get("payload", {}) if isinstance(record.get("payload"), dict) else {}
    images = _image_descriptors(payload, lineno)
    return jsonify({"text": _with_image_labels(_conversation_text(payload, record.get("type")), images)})


@app.route("/api/session/conversation/edit", methods=["POST"])
def api_session_conversation_edit():
    """按时间线语义直接修改一条记录的可读文本，并保留自动备份。"""
    data = json_body()
    if data is None:
        return jsonify({"error": "请求体必须是 JSON 对象"}), 400
    rel = data.get("path", "")
    lineno = data.get("line")
    new_text = data.get("text", "")
    if not isinstance(new_text, str):
        return jsonify({"error": "文本必须是字符串"}), 400
    try:
        p = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    with path_lock(p):
        if not p.exists() or not p.is_file():
            return jsonify({"error": "文件不存在"}), 404
        signature = file_signature(p)
        lines = p.read_text(encoding="utf-8").splitlines()
        if not isinstance(lineno, int) or isinstance(lineno, bool) or lineno < 0 or lineno >= len(lines):
            return jsonify({"error": "行号无效"}), 400
        try:
            record = json.loads(lines[lineno])
        except json.JSONDecodeError:
            return jsonify({"error": "该行不是有效 JSON，请使用编辑原始 JSON"}), 400
        if not isinstance(record, dict):
            return jsonify({"error": "该行 JSON 不是对象，请使用编辑原始 JSON"}), 400
        _set_conversation_text(record, new_text)
        lines[lineno] = json.dumps(record, ensure_ascii=False)
        try:
            bak = backup_and_write(p, "\n".join(lines) + "\n", signature)
        except FileChangedError:
            return jsonify({"error": "会话文件正在被其他程序修改，请重试", "conflict": True}), 409
    return jsonify({"ok": True, "backup": bak})


@app.route("/api/session/raw", methods=["POST"])
def api_session_raw():
    """直接用整行原始 JSON 覆盖某行（可修改任意字段/字符，先备份）。"""
    data = json_body()
    if data is None:
        return jsonify({"error": "请求体必须是 JSON 对象"}), 400
    rel = data.get("path", "")
    lineno = data.get("line")
    raw = data.get("raw", "")
    if not isinstance(raw, str):
        return jsonify({"error": "原始 JSON 必须是字符串"}), 400
    try:
        p = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    try:
        parsed = json.loads(raw)  # 校验合法 JSON
    except json.JSONDecodeError as e:
        return jsonify({"error": f"JSON 无效: {e}"}), 400
    if not isinstance(parsed, dict):
        return jsonify({"error": "JSONL 记录必须是对象"}), 400
    if "\n" in raw or "\r" in raw:
        raw = json.dumps(parsed, ensure_ascii=False)
    with path_lock(p):
        if not p.exists() or not p.is_file():
            return jsonify({"error": "文件不存在"}), 404
        signature = file_signature(p)
        lines = p.read_text(encoding="utf-8").splitlines()
        if not isinstance(lineno, int) or isinstance(lineno, bool) or lineno < 0 or lineno >= len(lines):
            return jsonify({"error": "行号无效"}), 400
        lines[lineno] = raw
        try:
            bak = backup_and_write(p, "\n".join(lines) + "\n", signature)
        except FileChangedError:
            return jsonify({"error": "会话文件正在被其他程序修改，请重试", "conflict": True}), 409
    return jsonify({"ok": True, "backup": bak, "row": _row_of(lineno, raw)})


@app.route("/api/session/backup", methods=["POST"])
def api_session_backup():
    """把选中的若干行（按行号）单独导出成一个带时间戳的 .bak 备份文件。

    与自动备份不同：这是用户主动“勾选要备份的内容再备份”，只写入选中的行。
    返回备份文件名与实际写入的行数。
    """
    data = json_body()
    if data is None:
        return jsonify({"error": "请求体必须是 JSON 对象"}), 400
    rel = data.get("path", "")
    lineset = data.get("lines")
    try:
        p = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    if not p.exists() or not p.is_file():
        return jsonify({"error": "文件不存在"}), 404
    if not isinstance(lineset, list) or not lineset:
        return jsonify({"error": "未选择任何行"}), 400
    want = sorted({n for n in lineset if isinstance(n, int) and not isinstance(n, bool) and n >= 0})
    with path_lock(p):
        all_lines = p.read_text(encoding="utf-8").splitlines()
        picked = [all_lines[n] for n in want if n < len(all_lines)]
        if not picked:
            return jsonify({"error": "选中的行无效"}), 400
        bak = write_selection_backup(p, "\n".join(picked) + "\n", len(picked))
    return jsonify({"ok": True, "backup": bak, "count": len(picked)})


@app.route("/api/session/conversation")
def api_session_conversation():
    """生成按原始行排序的对话时间线；非对话仅返回短预览，全文按需读取。"""
    rel = request.args.get("path", "")
    try:
        p = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    if not p.exists() or not p.is_file():
        return jsonify({"error": "文件不存在"}), 404

    event_dialogue = []
    fallback_dialogue = []
    non_dialogue = []
    last_event_assistant = None
    last_fallback_assistant = None
    total = 0

    with io.open(p, encoding="utf-8") as f:
        for lineno, line in enumerate(f):
            raw = line.rstrip("\r\n")
            if not raw.strip():
                continue
            record_index = total
            total += 1
            try:
                record = json.loads(raw)
            except json.JSONDecodeError:
                non_dialogue.append({
                    "line": lineno, "index": record_index, "kind": "other", "label": "invalid JSON",
                    "ts": "", "shown": raw[:600], "plen": len(raw), "images": [],
                })
                continue
            if not isinstance(record, dict):
                non_dialogue.append({
                    "line": lineno, "index": record_index, "kind": "other", "label": "non-object JSON",
                    "ts": "", "shown": raw[:600], "plen": len(raw), "images": [],
                })
                continue

            typ = _text_value(record.get("type", ""))
            payload = record.get("payload", {}) if isinstance(record.get("payload"), dict) else {}
            sub = _text_value(payload.get("type", ""))
            role = _text_value(payload.get("role", ""))
            ts = _text_value(record.get("timestamp", "") or payload.get("timestamp", ""))
            images = _image_descriptors(payload, lineno)

            if typ == "event_msg" and sub == "task_started":
                last_event_assistant = None
                last_fallback_assistant = None

            if typ == "event_msg" and sub in ("user_message", "agent_message"):
                kind = "user" if sub == "user_message" else "assistant"
                text = _with_image_labels(_text_value(payload.get("message", "")), images)
                item = {
                    "line": lineno, "index": record_index, "kind": kind,
                    "label": "用户" if kind == "user" else "模型",
                    "ts": ts, "text": text, "plen": len(text), "images": images,
                }
                event_dialogue.append(item)
                if kind == "assistant":
                    last_event_assistant = item
                continue

            if typ == "response_item" and sub == "message" and role in ("user", "assistant"):
                text = _with_image_labels(_summ(payload, typ), images)
                item = {
                    "line": lineno, "index": record_index, "kind": role,
                    "label": "用户" if role == "user" else "模型",
                    "ts": ts, "text": text, "plen": len(text), "images": images,
                }
                fallback_dialogue.append(item)
                if role == "assistant":
                    last_fallback_assistant = item
                continue

            event_text = _with_image_labels(_conversation_text(payload, typ), images)
            shown, plen = event_text[:600], len(event_text)
            item = {
                "line": lineno, "index": record_index, "kind": "other",
                "label": "/".join(x for x in (typ, sub) if x),
                "ts": ts, "shown": shown, "plen": plen, "images": images,
            }
            non_dialogue.append(item)
            if typ == "event_msg" and sub == "task_complete":
                duration = payload.get("duration_ms")
                thinking = payload.get("time_to_first_token_ms")
                for assistant in (last_event_assistant, last_fallback_assistant):
                    if assistant is not None:
                        if isinstance(duration, (int, float)) and not isinstance(duration, bool):
                            assistant["duration_ms"] = duration
                        if isinstance(thinking, (int, float)) and not isinstance(thinking, bool):
                            assistant["thinking_ms"] = thinking

    if event_dialogue:
        for item in fallback_dialogue:
            text = item.get("text", "")
            non_dialogue.append({
                "line": item["line"], "index": item["index"], "kind": "other",
                "label": f"response_item/message/{item['kind']}",
                "ts": item.get("ts", ""), "shown": text[:600], "plen": len(text),
                "images": item.get("images", []),
            })
        dialogue = event_dialogue
    else:
        dialogue = fallback_dialogue
    timeline = sorted(dialogue + non_dialogue, key=lambda item: item["line"])
    return jsonify({"path": rel, "items": timeline, "total": total,
                    "dialogue_count": len(dialogue), "other_count": len(non_dialogue)})


def _image_mime(data: bytes):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png", "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", "jpg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif", "gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp", "webp"
    if data.startswith(b"BM"):
        return "image/bmp", "bmp"
    return None, None


@app.route("/api/session/image")
def api_session_image():
    """只返回指定会话记录中明确引用的栅格图片。"""
    rel = request.args.get("path", "")
    try:
        lineno = int(request.args.get("line", -1))
        image_index = int(request.args.get("index", -1))
        p = safe_path(rel)
    except (TypeError, ValueError) as e:
        return jsonify({"error": str(e) or "参数无效"}), 400
    if not p.exists() or not p.is_file() or lineno < 0 or image_index < 0:
        return jsonify({"error": "图片参数无效"}), 400
    _raw, record = _read_jsonl_record(p, lineno)
    if not isinstance(record, dict):
        return jsonify({"error": "记录不存在"}), 404
    payload = record.get("payload", {}) if isinstance(record.get("payload"), dict) else {}
    sources = _image_sources(payload)
    if image_index >= len(sources):
        return jsonify({"error": "图片不存在"}), 404
    source = sources[image_index]
    value = source["value"]

    if source["kind"] == "local":
        image_path = Path(value).expanduser().resolve()
        if image_path.suffix.lower() not in {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"}:
            return jsonify({"error": "不支持的图片格式"}), 400
        if not image_path.exists() or not image_path.is_file() or image_path.stat().st_size > 50 * 1024 * 1024:
            return jsonify({"error": "图片不存在或过大"}), 404
        return send_file(image_path, conditional=True)

    encoded = value
    declared_mime = None
    if source["kind"] == "data":
        header, separator, encoded = value.partition(",")
        if not separator or ";base64" not in header:
            return jsonify({"error": "图片数据无效"}), 400
        declared_mime = header[5:].split(";", 1)[0].lower()
    if len(encoded) > 70 * 1024 * 1024:
        return jsonify({"error": "图片数据过大"}), 413
    try:
        data = base64.b64decode(encoded, validate=False)
    except (ValueError, TypeError):
        return jsonify({"error": "图片数据无效"}), 400
    mime, extension = _image_mime(data)
    if mime is None:
        return jsonify({"error": "无法识别图片格式"}), 400
    allowed_declared = {mime}
    if mime == "image/jpeg":
        allowed_declared.add("image/jpg")
    if declared_mime and declared_mime not in allowed_declared:
        return jsonify({"error": "图片格式不匹配"}), 400
    return send_file(io.BytesIO(data), mimetype=mime, download_name=f"session-image.{extension}",
                     conditional=True)


@app.route("/api/session/delete", methods=["POST"])
def api_session_delete():
    """删除会话中的任意一行（先备份）。"""
    data = json_body()
    if data is None:
        return jsonify({"error": "请求体必须是 JSON 对象"}), 400
    rel = data.get("path", "")
    lineno = data.get("line")
    try:
        p = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    with path_lock(p):
        if not p.exists() or not p.is_file():
            return jsonify({"error": "文件不存在"}), 404
        signature = file_signature(p)
        lines = p.read_text(encoding="utf-8").splitlines()
        if not isinstance(lineno, int) or isinstance(lineno, bool) or lineno < 0 or lineno >= len(lines):
            return jsonify({"error": "行号无效"}), 400
        del lines[lineno]
        try:
            bak = backup_and_write(
                p, "\n".join(lines) + ("\n" if lines else ""), signature
            )
        except FileChangedError:
            return jsonify({"error": "会话文件正在被其他程序修改，请重试", "conflict": True}), 409
    return jsonify({"ok": True, "backup": bak})


@app.route("/api/raw")
def api_raw():
    """原样下载任意文件。"""
    rel = request.args.get("path", "")
    try:
        p = safe_path(rel)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    if not p.exists() or not p.is_file():
        return jsonify({"error": "文件不存在"}), 404
    return send_file(p, mimetype="application/octet-stream", as_attachment=True,
                     download_name=p.name, conditional=True)


if __name__ == "__main__":
    print(f"Codex 根目录: {CODEX_ROOT}")
    if _AUTOCLOSE:
        threading.Thread(target=_watchdog, daemon=True).start()
        print(f"自动关闭已开启：{_PING_TIMEOUT:.0f} 秒无心跳则退出")
    app.run(host="127.0.0.1", port=8765, debug=False)
