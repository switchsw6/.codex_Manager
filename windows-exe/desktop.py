#!/usr/bin/env python3
""".codex_Manager Windows desktop entry point."""

import ctypes
import os
import threading

import webview
from werkzeug.serving import make_server

from app import app


class LocalServer:
    def __init__(self):
        self.server = make_server("127.0.0.1", 0, app, threaded=True)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server.server_port}"

    def start(self):
        self.thread.start()

    def stop(self):
        self.server.shutdown()
        self.thread.join(timeout=3)


def show_error(message):
    ctypes.windll.user32.MessageBoxW(0, message, ".codex_Manager", 0x10)


def main():
    server = LocalServer()
    server.start()
    try:
        webview.settings["ALLOW_DOWNLOADS"] = True
        webview.create_window(
            ".codex_Manager - Codex 文件与会话管理器",
            server.url,
            width=1440,
            height=900,
            min_size=(960, 640),
            text_select=True,
        )
        webview.start(gui="edgechromium", debug=False, private_mode=False)
    except Exception as error:
        show_error(
            ".codex_Manager 启动失败。\n\n"
            "请确认 Windows 10/11 已安装 Microsoft Edge WebView2 Runtime。\n\n"
            f"错误信息：{error}"
        )
        raise
    finally:
        server.stop()


if __name__ == "__main__":
    if os.name != "nt":
        raise SystemExit(".codex_Manager desktop build currently supports Windows only.")
    main()
