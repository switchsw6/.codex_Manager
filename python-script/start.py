#!/usr/bin/env python3
"""Start .codex_Manager in the default browser."""

import threading
import webbrowser
import socket
import os

from werkzeug.serving import make_server

from app import app


def main():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        preferred_port = 0 if probe.connect_ex(("127.0.0.1", 8765)) == 0 else 8765
    server = make_server("127.0.0.1", preferred_port, app, threaded=True)
    url = f"http://127.0.0.1:{server.server_port}"
    if os.environ.get("CODEX_MANAGER_NO_BROWSER") != "1":
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    print(f".codex_Manager 已启动：{url}")
    print("按 Ctrl+C 停止服务。")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()


if __name__ == "__main__":
    main()
