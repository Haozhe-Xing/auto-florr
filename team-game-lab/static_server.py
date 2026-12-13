#!/usr/bin/env python3
"""本地游戏静态服务器（多线程）。

标准库 http.server 是单线程串行处理：只要有一个连接半开（比如浏览器被强杀），
后续请求全部返回空响应，表现为"端口在线但页面打不开"。
这里用 ThreadingTCPServer，单个连接卡住不会拖死整个服务。
"""

import functools
import http.server
import os
import socketserver
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8899
ROOT = os.path.abspath(sys.argv[2]) if len(sys.argv) > 2 else os.getcwd()


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):  # 静音，避免日志膨胀
        pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    os.chdir(ROOT)
    handler = functools.partial(Handler, directory=ROOT)
    with Server(("127.0.0.1", PORT), handler) as httpd:
        httpd.serve_forever()
