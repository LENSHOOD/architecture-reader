"""Loopback project service. Only published snapshots and an optional static site are web-accessible."""

import argparse
import html
import json
import re
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .index import ROOT, STATE, projects_root
from .projects import Projects
from .publication import content_policy, publish, require
from .relay import ModelError
from .store import ReaderError, json_bytes, saved
from .traces import JobTrace

BASE = "/architecture-reader/"
API = BASE + "api/"
WEB = ROOT / "web"


def projects_page():
    shell = (WEB / "projects.html").read_text()
    for marker, filenames in {
        "STYLE": ["reader.css", "assistant.css", "projects.css"],
        "PANELS": ["assistant.html"],
        "SCRIPT": ["chat-stream.js", "assistant.js", "projects.js"],
    }.items():
        text = "\n".join((WEB / name).read_text() for name in filenames)
        shell = shell.replace(f"@@{marker}@@", text)
        if marker == "SCRIPT":
            # The hash covers exactly the text between the script tags.
            shell = shell.replace("@@POLICY@@", html.escape(content_policy(text)))
    return shell.encode()


class Handler(SimpleHTTPRequestHandler):
    server_version = "ArchitectureReader/1"
    # An optional directory of unrelated static pages hosted beside the reader. Without it
    # only the reader's own routes exist, so no local file is reachable through this origin.
    site = None

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=self.site or str(STATE / "no-site"), **kwargs)

    @property
    def projects(self):
        return self.server.projects

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        if self.path.startswith(BASE):
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Frame-Options", "DENY")
        super().end_headers()

    def redirect(self, target):
        self.send_response(302)
        self.send_header("Location", target)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def send_bytes(
        self, data, mime="application/json; charset=utf-8", status=200, head=False
    ):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if not head:
            self.wfile.write(data)

    def json(self, obj, status=200, head=False):
        self.send_bytes(json_bytes(obj), status=status, head=head)

    def local(self, write=False):
        port = self.server.server_port
        hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        host = self.headers.get("Host")
        # A browser states where each request was initiated. A page on another origin, even
        # one on another local port, must not reach the reader. Clients that are not
        # browsers do not send the header and are judged by Host and Origin alone.
        site = self.headers.get("Sec-Fetch-Site")
        if (
            host not in hosts
            or (site and site not in ("same-origin", "none"))
            or (self.headers.get("Origin") and self.headers["Origin"] != "http://" + host)
        ):
            self.json({"error": "只接受本机同源请求"}, 403)
            return False
        if write and (
            self.headers.get("X-Architecture-Reader") != "1"
            or self.headers.get_content_type() != "application/json"
        ):
            self.json({"error": "需要阅读器的 JSON 请求"}, 403)
            return False
        return True

    def do_POST(self):
        if not self.local(write=True):
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            require(0 < size <= 131072, "请求大小无效")
            data = json.loads(self.rfile.read(size))
            require(isinstance(data, dict), "需要 JSON 对象")
            path = urlsplit(self.path).path
            if path == API + "settings":
                with self.projects.lock:
                    self.json(self.projects.relay.save(data))
            elif path == API + "test":
                cfg = self.projects.relay.config()
                with self.projects.model_slots:
                    res = self.projects.model_call(cfg, '检验连接，仅输出 {"ok":true}')
                require(res.get("ok") is True, "模型未按预期响应")
                self.json({"ok": True, "model": cfg["model"]})
            elif path == API + "projects":
                self.json(self.projects.save(data.get("id"), data), 202)
            elif m := re.fullmatch(API + r"projects/([a-z0-9-]+)/(jobs|chat)", path):
                pid, action = m.groups()
                if action == "jobs":
                    self.json(
                        self.projects.start(
                            pid,
                            data.get("kind"),
                            data.get("repo"),
                            data.get("room"),
                            data.get("version"),
                            resume=data.get("resume", True),
                            focus=data.get("focus"),
                            mechanism=data.get("mechanism"),
                        ),
                        202,
                    )
                elif "application/x-ndjson" in self.headers.get("Accept", ""):
                    self.chat_stream(pid, data)
                else:
                    self.json(self.projects.ask(pid, data))
            else:
                self.json({"error": "未知请求"}, 404)
        except (BrokenPipeError, ConnectionResetError):
            return
        except (ReaderError, ValueError, KeyError, TypeError, AttributeError) as e:
            self.json({"error": str(e)[:420]}, 400)
        except ModelError as e:
            self.json({"error": str(e)}, 502)
        except OSError:
            self.json({"error": "本机工作区读取或写入失败。"}, 500)

    def chat_stream(self, pid, data):
        # Start after request/snapshot validation, preserving JSON error status for existing callers.
        started = False

        def send(frame):
            nonlocal started
            if not started:
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
                self.send_header("Connection", "close")
                self.close_connection = True
                self.end_headers()
                started = True
            self.wfile.write(json_bytes(frame) + b"\n")
            self.wfile.flush()

        try:
            result = self.projects.ask(
                pid, data, on_event=lambda event: send({"type": "activity", **event})
            )
            send({"type": "answer", **result})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:
            if not started:
                raise
            # SDK diagnostics, prompts and unvalidated model output never become public stream events.
            message = (
                str(exc)
                if isinstance(exc, ModelError)
                else "本轮未能完成源码查询或引用校验，请重试。"
            )
            send({"type": "error", "error": message})

    def get(self, head=False):
        if not self.local():
            return
        url = urlsplit(self.path)
        path = url.path
        projects = self.projects
        try:
            if path == API + "settings":
                self.json(projects.relay.public(), head=head)
            elif path == API + "projects":
                self.json(projects.list(), head=head)
            elif m := re.fullmatch(
                API + r"projects/([a-z0-9-]+)/jobs/([a-f0-9]{32})/trace", path
            ):
                job = projects.job(m[1])
                result = JobTrace(projects.home(m[1]), m[2]).page(
                    int(parse_qs(url.query).get("cursor", [0])[0])
                )
                result["running"] = job.get("id") == m[2] and job["state"] in (
                    "queued",
                    "running",
                )
                self.json(result, head=head)
            elif m := re.fullmatch(API + r"projects/([a-z0-9-]+)(/job)?", path):
                self.json(
                    projects.job(m[1]) if m[2] else projects.detail(m[1]), head=head
                )
            elif m := re.fullmatch(
                BASE + r"p/([a-z0-9-]+)/([a-z0-9-]+)/(scan-site|candidate-site)", path
            ):
                query = parse_qs(url.query)
                version, site = query["v"][0], int(query["site"][0])
                if m[3] == "candidate-site":
                    excerpt = projects.candidate_excerpt(
                        m[1], m[2], version, query["id"][0], site
                    )
                else:
                    excerpt = projects.scan_excerpt(
                        m[1], m[2], version, int(query["hit"][0]), site
                    )
                self.json(excerpt, head=head)
            elif m := re.fullmatch(
                BASE + r"p/([a-z0-9-]+)/([a-z0-9-]+)/source", path
            ):
                query = parse_qs(url.query)
                version = query.get("v", [""])[0]
                source_path = query.get("path", [""])[0]
                raw_line = query.get("line", ["1"])[0]
                require(re.fullmatch(r"[1-9][0-9]{0,6}", raw_line), "源码行号无效")
                source = projects.source_file(
                    m[1], m[2], version, source_path, int(raw_line)
                )
                self.json(source, head=head)
            elif m := re.fullmatch(
                BASE + r"p/([a-z0-9-]+)/([a-z0-9-]+)/object-index-v1\.json", path
            ):
                version = parse_qs(url.query).get("v", [""])[0]
                file = projects.folder(m[1], m[2], version) / "object-index-v1.json"
                require(file.is_file(), "该版本没有对象索引")
                self.send_bytes(file.read_bytes(), head=head)
            elif m := re.fullmatch(
                BASE + r"p/([a-z0-9-]+)/([a-z0-9-]+)/(scan|candidates)\.json", path
            ):
                version = parse_qs(url.query).get("v", [""])[0]
                if m[3] == "candidates":
                    file = projects.candidate_file(m[1], m[2], version)
                else:
                    file = projects.folder(m[1], m[2], version) / "scan.json"
                    require(file.is_file(), "该版本没有外部扫描存档")
                self.send_bytes(file.read_bytes(), head=head)
            elif path in (BASE + "projects/", BASE + "projects"):
                self.send_bytes(projects_page(), "text/html; charset=utf-8", head=head)
            elif m := re.fullmatch(BASE + r"p/([a-z0-9-]+)/([a-z0-9-]+)/?", path):
                pid, rid = m[1], m[2]
                self.reader(pid, rid, url, head)
            elif path in (BASE, BASE + "index.html"):
                # The workbench root leads on: to the only project's own address, where the
                # page's relative links resolve, or to the list when the reader must choose.
                listed = projects.list()
                if len(listed) == 1:
                    repos = projects.publication(listed[0]["id"])["repos"]
                    if len(repos) == 1:
                        rid = next(iter(repos))
                        self.redirect(BASE + f"p/{listed[0]['id']}/{rid}/")
                        return
                self.redirect(BASE + "projects/")
            elif path.startswith(API):
                self.json({"error": "未知请求"}, 404, head=head)
            elif self.site:
                super().do_HEAD() if head else super().do_GET()
            else:
                self.json({"error": "未知请求"}, 404, head=head)
        except (BrokenPipeError, ConnectionResetError):
            return
        except (KeyError, ValueError, OSError) as e:
            self.json({"error": str(e)[:250]}, 404, head=head)

    def reader(self, pid, rid, url, head=False):
        """Serve one published repository snapshot, refreshing its page after a UI change."""
        projects = self.projects
        version = parse_qs(url.query).get("v", [None])[0] or projects.publication(
            pid
        )["repos"][rid]["version"]
        folder = projects.folder(pid, rid, version)
        file = folder / "index.html"
        if file.stat().st_mtime_ns < max(
            x.stat().st_mtime_ns for x in WEB.iterdir() if x.is_file()
        ):
            publish(saved(folder / "payload.json"), file)
        self.send_bytes(file.read_bytes(), "text/html; charset=utf-8", head=head)

    def do_HEAD(self):
        self.get(True)

    def do_GET(self):
        self.get()


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="reader serve", description="启动本机架构工作区"
    )
    parser.add_argument("--port", type=int, default=4310, help="本机监听端口")
    parser.add_argument(
        "--projects-dir",
        type=Path,
        default=projects_root(),
        help="项目、Git 副本与发布快照的存放目录，默认为 .reader/projects",
    )
    parser.add_argument(
        "--site",
        type=Path,
        help="可选：在阅读器之外同时托管的静态站点目录",
    )
    parser.add_argument(
        "--seed-repo",
        type=Path,
        help="工作区还没有该项目时，加入这个本机仓库并立即发布一份物理视图",
    )
    parser.add_argument("--seed-name", help="种子项目在项目工作台中的名称")
    args = parser.parse_args(argv)
    # Take the socket before touching job state. One writer owns the project directory.
    import fcntl

    args.projects_dir.mkdir(parents=True, exist_ok=True)
    with (args.projects_dir / ".server.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("该项目目录已有阅读器服务在运行。")
        if args.site:
            require(
                not args.projects_dir.resolve().is_relative_to(args.site.resolve()),
                "项目存储应位于静态站点目录之外",
            )

        class LocalHandler(Handler):
            site = str(args.site.resolve()) if args.site else None

        with ThreadingHTTPServer(("127.0.0.1", args.port), LocalHandler) as httpd:
            httpd.projects = Projects(args.projects_dir)
            if args.seed_repo:
                httpd.projects.seed(args.seed_repo.resolve(), args.seed_name)
            print(f"项目工作台 http://127.0.0.1:{args.port}{BASE}projects/", flush=True)
            httpd.serve_forever()
