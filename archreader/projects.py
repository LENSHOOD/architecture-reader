"""A project owns its clones, jobs and a single atomic pointer to a verified publication."""

import hashlib
import json
import os
import re
import shutil
import subprocess
import threading
import uuid
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

from . import intelligence, scanning, smells
from .agent import Explorer, run_analysis
from .discovery import suggested_rooms
from .index import compiler, projects_root
from .publication import (
    load_analysis,
    materialize,
    prepare_published_payload,
    publish,
    require,
)
from .relay import PROVIDER, ModelError, Relay, invoke, retry_transient, text
from .smell_catalog import build_catalog
from .store import ReaderError, Snapshot, atomic, explain, json_bytes, saved
from .traces import FIELDS, JobTrace, clean, public_item

RUNNING = {"queued", "running"}
SMELL_JOBS = ("smells", "smells-more", "smells-all")
PINNED_JOBS = ("room", "rebuild", *SMELL_JOBS)


def now():
    return datetime.now(UTC).isoformat(timespec="seconds")


VERSION = re.compile(r"[a-f0-9]{32}")


def snapshot_retention():
    """Snapshot versions kept per repository: ``ARCHREADER_KEEP_SNAPSHOTS``, 0 keeps every one."""
    try:
        return max(0, min(1000, int(os.environ.get("ARCHREADER_KEEP_SNAPSHOTS", 10))))
    except ValueError:
        return 10


def slug(label):
    return re.sub(r"[^a-z0-9]+", "-", label.lower()).strip("-")[:48] or "project"


def git(*args, cwd=None):
    proc = subprocess.run(
        [
            "git",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "protocol.ext.allow=never",
            *args,
        ],
        cwd=cwd,
        capture_output=True,
        timeout=300,
        check=False,
        env={
            **os.environ,
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_SSH_COMMAND": "ssh -oBatchMode=yes -oStrictHostKeyChecking=yes",
        },
    )
    if proc.returncode:
        raise ReaderError(
            "Git 操作失败，请检查仓库地址、分支及本机 Git 凭证。"
            if not cwd
            else "Git 同步失败，请核对远端、分支及本机 Git 凭证。"
        )
    return proc.stdout.decode().strip()


def repository(value):
    source = text(value.get("source"), 2048)
    if source.startswith(("/", "~/")):
        source = str(Path(source).expanduser().resolve())
        require(Path(source).is_dir(), "本地仓库目录不存在")
        git("rev-parse", "--git-dir", cwd=source)
    elif (
        re.fullmatch(r"(?:[\w.-]+@)?[\w][\w.-]*:[\w./~-]+", source)
        and "::" not in source
    ):
        pass
    else:
        u = urlsplit(source)
        require(
            u.scheme in ("https", "http", "ssh")
            and u.hostname
            and not u.hostname.startswith("-")
            and not u.password
            and not u.query
            and not u.fragment
            and (not u.username or u.scheme == "ssh"),
            "请使用 Git HTTPS、SSH 或本地绝对路径。凭证由本机 Git 管理。",
        )
    branch = value.get("branch", "").strip()
    if branch:
        text(branch)
        require(
            not branch.startswith("-")
            and git("check-ref-format", "--branch", branch) == branch,
            "请输入有效分支名",
        )
    base = re.split(r"[/:]", source.rstrip("/"))[-1].removesuffix(".git")
    name = text(value.get("name") or base)
    key = (
        slug(base)
        + "-"
        + hashlib.sha256((source + "\0" + branch).encode()).hexdigest()[:8]
    )
    return {"id": key, "name": name, "source": source, "branch": branch}


def clone_repo(repo, dest):
    if (dest / ".git").is_dir():
        require(
            git("remote", "get-url", "origin", cwd=dest) == repo["source"],
            "本机副本的 origin 已变化，请检查工作区",
        )
        return
    require(not dest.exists(), "克隆目录已存在且不是本项目的 Git 副本")
    dest.parent.mkdir(parents=True, exist_ok=True)
    staging = dest.with_name(".clone-" + uuid.uuid4().hex)
    try:
        branch = ["--branch", repo["branch"]] if repo["branch"] else []
        git(
            "clone",
            "--no-hardlinks",
            "--single-branch",
            "--no-recurse-submodules",
            *branch,
            "--",
            repo["source"],
            str(staging),
        )
        staging.rename(dest)
    finally:
        if staging.exists():
            shutil.rmtree(staging)


def advance_checkout(dest, branch, revision):
    """Advance just the clean managed branch. Analysis always reads the fetched Git object."""
    if git("rev-parse", "HEAD", cwd=dest) == revision:
        return True
    try:
        expected = branch or git(
            "symbolic-ref", "--short", "refs/remotes/origin/HEAD", cwd=dest
        ).removeprefix("origin/")
        if git("symbolic-ref", "--short", "HEAD", cwd=dest) != expected or git(
            "status", "--porcelain", cwd=dest
        ):
            return False
        git("merge-base", "--is-ancestor", "HEAD", revision, cwd=dest)
        git("merge", "--ff-only", "--no-overwrite-ignore", revision, cwd=dest)
        return True
    except ReaderError:
        return False


def archived_scan(snap, folder, report):
    if report["schema"] == 1:
        return None
    archive = folder / "scan.json"
    require(archive.is_file(), "该快照缺少原始扫描存档")
    data = saved(archive)
    require(data["commit"] == snap.commit, "扫描证据所属提交已变化")
    for hit in data["signals"]:
        for site in hit["sites"]:
            require(
                site.pop("blob") == snap.tree[site["path"]][0],
                "扫描证据的 Git blob 已变化",
            )
    return {
        "fingerprint": report["scanFingerprint"],
        "hits": data["signals"],
        "engines": data["engines"],
        "languages": data["languages"],
    }


def review_scan(home, key, snap, facts, progress, previous, folder, all_remaining):
    if (
        all_remaining
        and previous
        and (previous["schema"] == 1 or (folder / "scan.json").is_file())
    ):
        progress("读取当前快照已发布的扫描证据")
        return archived_scan(snap, folder, previous)
    sonar_file = home / "sonar" / key / (snap.commit + ".json")
    return scanning.scan(
        snap,
        facts,
        progress,
        cache_dir=home / "scans" / key,
        sonar=saved(sonar_file) if sonar_file.is_file() else None,
    )


class Projects:
    def __init__(self, root=None, relay=None, model_call=invoke):
        self.root = Path(root or projects_root()).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.catalog_lock = threading.Lock()
        self.relay = relay or Relay()
        self.model_call = model_call
        self.model_slots = threading.BoundedSemaphore(3)
        for file in self.root.glob("*/job.json"):
            job = saved(file)
            if job["state"] in RUNNING:
                job.update(state="failed", message="本地服务已重启，可重新运行此任务。")
                atomic(file, json_bytes(job))

    def home(self, pid):
        require(
            isinstance(pid, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,80}", pid),
            "无效项目 ID",
        )
        return self.root / pid

    def conf(self, pid):
        path = self.home(pid) / "project.json"
        require(path.is_file(), "找不到该项目")
        return saved(path)

    def publication(self, pid):
        path = self.home(pid) / "published.json"
        return (
            saved(path)
            if path.exists()
            else {"id": "", "repos": {}, "summary": "", "edges": []}
        )

    def job(self, pid):
        path = self.home(pid) / "job.json"
        return saved(path) if path.is_file() else {"state": "idle", "message": ""}

    def list(self):
        return [
            self.detail(f.parent.name) for f in sorted(self.root.glob("*/project.json"))
        ]

    def detail(self, pid):
        conf = self.conf(pid)
        for repo in conf["repos"]:
            dest = self.home(pid) / "repos" / repo["id"]
            repo.update(cloned=(dest / ".git").is_dir(), directory=str(dest))
        history_dir = self.home(pid) / "traces"
        recent = sorted(
            history_dir.glob("*.meta.json"),
            key=lambda f: f.stat().st_mtime_ns,
            reverse=True,
        )[:8]
        return {
            **conf,
            "published": self.publication(pid),
            "job": self.job(pid),
            "recentJobs": [saved(f) for f in recent],
        }

    def save(self, pid, data):
        name = text(data.get("name"), 120)
        raw = data.get("repos")
        require(
            isinstance(raw, list) and 1 <= len(raw) <= 32, "项目需要 1 至 32 个仓库"
        )
        repos = [repository(r) for r in raw]
        require(len({r["id"] for r in repos}) == len(repos), "同一仓库和分支重复")
        with self.lock:
            if pid:
                self.conf(pid)
            else:
                pid = slug(name) + "-" + uuid.uuid4().hex[:8]
            require(self.job(pid)["state"] not in RUNNING, "当前任务还在运行")
            atomic(
                self.home(pid) / "project.json",
                json_bytes({"id": pid, "name": name, "repos": repos}),
            )
            self.start(pid, "clone")
            return self.detail(pid)

    def seed(self, repo_path, name=None):
        """Add a local repository as a ready-to-read project when no project lists it.

        The first publication comes from the physical facts (plus a curated baseline when
        the commit has one), so the repository can be read before any model runs.
        """
        repo_path = Path(repo_path).resolve()
        if not repo_path.is_dir():
            raise ReaderError("种子仓库目录不存在：" + str(repo_path))
        branch = git("rev-parse", "--abbrev-ref", "HEAD", cwd=repo_path)
        title = text(name or repo_path.name, 120)
        spec = repository(
            {
                "source": str(repo_path),
                "name": repo_path.name,
                "branch": "" if branch == "HEAD" else branch,
            }
        )
        with self.lock:
            if any(
                repo["id"] == spec["id"]
                for file in self.root.glob("*/project.json")
                for repo in saved(file)["repos"]
            ):
                return
            pid = slug(title) + "-" + uuid.uuid4().hex[:8]
            home = self.home(pid)
        project = {"id": pid, "name": title, "repos": [spec]}
        try:
            clone_repo(spec, home / "repos" / spec["id"])
            snap = Snapshot(home / "repos" / spec["id"], "HEAD")
            doc, baseline = load_analysis(snap)
            facts = compiler(snap, baseline)
            payload = materialize(snap, facts, doc)
            with self.lock:
                record = self.stage(pid, spec, doc, payload)
                release = {
                    "id": uuid.uuid4().hex,
                    "time": now(),
                    "repos": {spec["id"]: record},
                    **intelligence.overview(title, {spec["id"]: payload}, None),
                }
                atomic(home / "published.json", json_bytes(release))
                atomic(home / "project.json", json_bytes(project))
        except Exception:
            shutil.rmtree(home, ignore_errors=True)
            raise
        self.prune(pid, spec["id"])

    def stage(self, pid, spec, doc, payload, *, catalog=None, previous_folder=None):
        rid = spec["id"]
        version = uuid.uuid4().hex
        folder = self.home(pid) / "snapshots" / rid / version
        payload["workspace"] = {"project": pid, "repo": rid, "version": version}
        folder.mkdir(parents=True, exist_ok=True)
        report = payload.get("smellReport") or {}
        fingerprint = report.get("scanFingerprint")
        if fingerprint and re.fullmatch(r"[a-f0-9]{64}", fingerprint):
            archive = (
                self.home(pid) / "scans" / rid / "reports" / (fingerprint + ".json")
            )
            if not archive.is_file() and previous_folder:
                prior = saved(previous_folder / "payload.json")
                if (prior.get("smellReport") or {}).get(
                    "scanFingerprint"
                ) == fingerprint and prior["commit"] == payload["commit"]:
                    archive = previous_folder / "scan.json"
            if archive.is_file():
                (folder / "scan.json").hardlink_to(archive)
                report["download"] = True
        if (
            report
            and not catalog
            and previous_folder
            and (previous_folder / "candidates.json").is_file()
        ):
            # An unchanged review can be reused for a new publication of the same commit.
            catalog = saved(previous_folder / "candidates.json")
        if catalog:
            require(
                catalog["commit"] == payload["commit"]
                and catalog["scanFingerprint"] == fingerprint,
                "候选清单与待发布的快照不符",
            )
            atomic(
                folder / "candidates.json", json_bytes({**catalog, "version": version})
            )
        atomic(folder / "analysis.json", json_bytes(doc))
        # Persist the same compact payload that the browser receives. The full
        # materialized payload remains available to the caller for project-level
        # aggregation during this run.
        compact = prepare_published_payload(payload, folder / "index.html")
        atomic(folder / "payload.json", json_bytes(compact))
        publish(compact, folder / "index.html")
        return {
            "id": rid,
            "name": spec["name"],
            "version": version,
            "commit": payload["commit"],
            "analysisId": payload["analysisId"],
            "imports": len(payload["statements"]),
            "files": payload["indexed"]
            + payload["frontendIndexed"]
            + payload.get("sourceOnly", 0),
            "floors": len(payload["packageAnalysis"]["floors"]),
            "proofs": len(payload["evidence"]),
        }

    def folder(self, pid, rid, version):
        require(
            isinstance(rid, str)
            and re.fullmatch(r"[a-z0-9-]{1,80}", rid)
            and isinstance(version, str)
            and re.fullmatch(r"[a-f0-9]{32}", version),
            "无效快照",
        )
        folder = self.home(pid) / "snapshots" / rid / version
        require((folder / "payload.json").is_file(), "未找到已构建的快照")
        return folder

    def prune(self, pid, rid, keep=None):
        """Remove the oldest snapshot versions of one repository.

        Every publication adds a folder holding a page and an object index, so a
        repository analysed regularly would grow without bound. The newest ``keep``
        versions stay and the published one always among them; a link to a removed
        version no longer opens. Folders without a payload are what an interrupted
        job left behind. Returns the names of the removed versions.
        """
        keep = snapshot_retention() if keep is None else keep
        require(
            isinstance(rid, str) and re.fullmatch(r"[a-z0-9-]{1,80}", rid),
            "无效仓库 ID",
        )
        complete, partial = [], []
        for folder in (self.home(pid) / "snapshots" / rid).glob("*/"):
            if not folder.is_dir() or not VERSION.fullmatch(folder.name):
                continue
            payload = folder / "payload.json"
            try:
                if payload.is_file():
                    complete.append((payload.stat().st_mtime_ns, folder))
                else:
                    partial.append(folder)
            except OSError:
                continue  # Another job or request is already removing this folder.
        ordered = [
            folder
            for _, folder in sorted(complete, key=lambda item: item[0], reverse=True)
        ]
        published = self.publication(pid)["repos"].get(rid, {}).get("version")
        removed = []
        for folder in partial + (ordered[keep:] if keep else []):
            if folder.name == published:
                continue
            shutil.rmtree(folder, ignore_errors=True)
            removed.append(folder.name)
        return removed

    def candidate_file(self, pid, rid, version):
        """Older snapshots derive this read-only index once from their original inputs."""
        folder = self.folder(pid, rid, version)
        path = folder / "candidates.json"
        if path.exists():
            return path
        with self.catalog_lock:
            if path.exists():
                return path
            commit = saved(folder / "payload.json")["commit"]
            snap = Snapshot(self.home(pid) / "repos" / rid, commit)
            doc, baseline = load_analysis(snap, folder / "analysis.json")
            report = doc.get("smellReport")
            require(report, "该快照还没有异味报告")
            scan = archived_scan(snap, folder, report)
            shapes = []
            compiler(snap, baseline, shapes=shapes)
            grouped = smells.group_candidates(shapes, scan)
            catalog = build_catalog(snap, grouped, report, scan["hits"] if scan else [])
            atomic(path, json_bytes({**catalog, "version": version}))
            return path

    def candidate_excerpt(self, pid, rid, version, cid, position):
        require(
            isinstance(cid, str) and re.fullmatch(r"sm-[0-9a-f]{16}", cid),
            "无效候选 ID",
        )
        catalog = saved(self.candidate_file(pid, rid, version))
        row = next((r for r in catalog["groups"] if r["id"] == cid), None)
        require(catalog["version"] == version and row, "该快照没有此候选")
        return self._site_excerpt(
            pid, rid, version, catalog["commit"], row["sites"], position
        )

    def scan_excerpt(self, pid, rid, version, hit, position):
        folder = self.folder(pid, rid, version)
        archive = saved(folder / "scan.json")
        records = archive["signals"]
        require(type(hit) is int and 0 <= hit < len(records), "找不到扫描记录")
        return self._site_excerpt(
            pid, rid, version, archive["commit"], records[hit]["sites"], position
        )

    def _site_excerpt(self, pid, rid, version, commit, sites, position):
        folder = self.folder(pid, rid, version)
        require(type(position) is int and 0 <= position < len(sites), "找不到源码位置")
        site = sites[position]
        require(
            commit == saved(folder / "payload.json")["commit"], "源码记录与快照提交不符"
        )
        snap = Snapshot(self.home(pid) / "repos" / rid, commit)
        path, line, end = site["path"], site["start"], site["end"]
        require(
            path in snap.tree and snap.tree[path][0] == site["blob"],
            "源码位置与 Git blob 不符",
        )
        lines = snap.lines(path)
        require(1 <= line <= end <= len(lines), "源码位置超出文件范围")
        first = max(1, line - 3)
        return {
            "path": path,
            "commit": commit,
            "blob": site["blob"],
            "line": line,
            "end": end,
            "blocks": [[first, lines[first - 1 : line + 8]]],
        }

    def source_file(self, pid, rid, version, path, line=1):
        """Read a bounded source window from the Git tree of a published snapshot."""
        require(isinstance(path, str) and path, "需要源码路径")
        require(
            not path.startswith("/")
            and "\\" not in path
            and "\x00" not in path
            and all(part not in ("", ".", "..") for part in path.split("/")),
            "源码路径无效",
        )
        require(type(line) is int and line >= 1, "源码行号无效")
        folder = self.folder(pid, rid, version)
        payload = saved(folder / "payload.json")
        snap = Snapshot(self.home(pid) / "repos" / rid, payload["commit"])
        require(path in snap.tree, "源码路径不存在：" + path)
        lines = snap.lines(path)
        require(1 <= line <= max(1, len(lines)), "源码行号超出文件范围")
        # Keep the browser responsive for generated files while still giving a
        # file-level code view large enough for ordinary source files.
        limit = 2000
        if len(lines) <= limit:
            start = 1
            visible = lines
        else:
            half = limit // 2
            start = max(1, min(line - half, len(lines) - limit + 1))
            visible = lines[start - 1 : start - 1 + limit]
        return {
            "path": path,
            "commit": snap.commit,
            "blob": snap.tree[path][0],
            "start": start,
            "end": start + len(visible) - 1,
            "total": len(lines),
            "line": line,
            "lines": visible,
            "truncated": len(visible) != len(lines),
        }

    def start(self, pid, kind, rid=None, room=None, expected=None):
        with self.lock:
            conf = self.conf(pid)
            ids = {r["id"] for r in conf["repos"]}
            require(
                kind in ("clone", "project", "system", *PINNED_JOBS),
                "未知任务类型",
            )
            require(kind in ("clone", "project") or rid in ids, "此仓库未配置在项目中")
            if kind == "room":
                require(
                    isinstance(room, str)
                    and len(room) < 1500
                    and not room.startswith("/")
                    and ".." not in room.split("/"),
                    "无效目录",
                )
            if kind in PINNED_JOBS:
                rec = self.publication(pid)["repos"].get(rid)
                require(rec, "请先完成项目分析")
                require(
                    expected == rec["version"]
                    or (not expected and kind != "smells-all"),
                    "页面快照已更新，请刷新后重新分析。",
                )
            require(self.job(pid)["state"] not in RUNNING, "项目已有任务在运行")
            cfg = None if kind == "clone" else self.relay.config()
            require(cfg is None or cfg.get("secret"), "请先在模型设置中配置中转站密钥")
            previous = self.job(pid)
            if previous.get("trace"):
                metadata = {
                    k: previous[k]
                    for k in ("id", "kind", "started", "state", "room")
                    if k in previous
                }
                atomic(
                    self.home(pid) / "traces" / (previous["id"] + ".meta.json"),
                    json_bytes(metadata),
                )
            job = {
                "room": room if kind == "room" else None,
                "repo": rid,
                "version": expected,
                "id": uuid.uuid4().hex,
                "state": "queued",
                "kind": kind,
                "started": now(),
                "message": "任务已排队",
                "events": [],
            }
            JobTrace(self.home(pid), job["id"]).write("stage", "任务已排队")
            job["trace"] = True
            atomic(self.home(pid) / "job.json", json_bytes(job))
            threading.Thread(
                target=self._run, args=(conf, job.copy(), cfg, rid, room), daemon=True
            ).start()
            return job

    def _run(self, conf, job, cfg, rid, room):
        pid = conf["id"]
        home = self.home(pid)
        kind = job["kind"]

        log = JobTrace(home, job["id"])
        phase = ""

        def trace(kind, message):
            log.write(kind, message, phase, (cfg or {}).get("secret", ""))

        def progress(message, state="running"):
            nonlocal phase
            if "次模型调用" not in message:
                phase = message
            message = clean(message, (cfg or {}).get("secret", ""))
            trace("stage" if state != "failed" else "error", message)
            job.update(message=message, state=state)
            job["events"] = (job["events"] + [{"time": now(), "message": message}])[
                -100:
            ]
            atomic(home / "job.json", json_bytes(job))

        def coverage(reviewed, total):
            job["reviewProgress"] = {
                "reviewed": reviewed,
                "total": total,
                "remaining": total - reviewed,
            }
            progress(
                f"整仓已复核 {reviewed:,} / {total:,} 组，剩余 {total - reviewed:,} 组"
            )

        label = ""

        def call(prompt):
            call.rounds += 1
            progress(f"{label} · {cfg['model']} · 第 {call.rounds} 次模型调用")
            seen = set()

            def item(kind, row):
                data = public_item(kind, row)
                if not data:
                    return
                message = json.dumps(data, ensure_ascii=False, indent=2)
                if message not in seen:
                    seen.add(message)
                    trace("model", message)

            with self.model_slots:
                result = (
                    invoke(cfg, prompt, item)
                    if self.model_call is invoke
                    else self.model_call(cfg, prompt)
                )
            # Some relays deliver only a final result, and tests/other providers may not stream.
            for kind in FIELDS:
                rows = result.get(kind, [])
                for row in rows if isinstance(rows, list) else [rows]:
                    item(kind, row)
            if isinstance(result.get("summary"), str):
                trace("model", result["summary"])
            return result

        call.trace = trace
        call.rounds = 0
        try:
            progress("准备项目工作区")
            journal = None
            old = self.publication(pid)
            records = dict(old["repos"])
            payloads = {}
            for spec in conf["repos"]:
                key = spec["id"]
                catalog = {}
                label = spec["name"]
                dest = home / "repos" / key
                if kind not in ("project", "clone") and key != rid:
                    continue
                progress(f"{label} · 检查并克隆仓库")
                clone_repo(spec, dest)
                if kind == "clone":
                    continue
                before = records.get(key)
                if kind in PINNED_JOBS:
                    rev = before["commit"]
                else:
                    progress(f"{label} · 获取分支提交")
                    git(
                        "fetch",
                        "--no-tags",
                        "--no-recurse-submodules",
                        "origin",
                        "refs/heads/" + spec["branch"] if spec["branch"] else "HEAD",
                        cwd=dest,
                    )
                    rev = git("rev-parse", "FETCH_HEAD", cwd=dest)
                    if not advance_checkout(dest, spec["branch"], rev):
                        progress(
                            f"{label} · 分析采用已获取的 {rev[:8]}，本机副本保留原工作树。"
                        )
                snap = Snapshot(dest, rev)
                progress(
                    f"{label} · {snap.commit[:8]} · 建立多语言源码清单与 Python / TS / JS 导入索引"
                )
                same = before and before["commit"] == snap.commit
                prev = self.folder(pid, key, before["version"]) if same else None
                doc, baseline = load_analysis(
                    snap, prev / "analysis.json" if prev else None
                )
                review_only = kind in SMELL_JOBS
                all_remaining = kind == "smells-all"
                previous = doc.get("smellReport")
                if all_remaining and previous:
                    total = sum(r["candidates"] for r in previous["rules"])
                    if len(previous["reviewed"]) == total:
                        coverage(total, total)
                        progress("此提交的候选已全部复核。", "done")
                        return
                shapes = None if kind == "room" else []
                facts = compiler(snap, baseline, shapes=shapes)
                if not baseline and not same:
                    doc["name"] = spec["name"]
                call.rounds = 0
                if kind == "room":
                    progress(f"{label} · 解读 {room or '/'} 的直接成员与职责")
                    run_analysis(snap, facts, doc, cfg["model"], room, call, PROVIDER)
                elif not review_only:
                    if (
                        kind != "rebuild"
                        and doc.get("model")
                        and (
                            baseline
                            or doc.get("generation", {}).get("system", {}).get("method")
                            == 2
                        )
                    ):
                        intelligence.review_existing(
                            snap, facts, doc, cfg["model"], call
                        )
                    else:
                        progress(f"{label} · 根据请求流程与工作区依赖重建 C1–C3")
                        run_analysis(
                            snap,
                            facts,
                            doc,
                            cfg["model"],
                            invoke=call,
                            provider=PROVIDER,
                        )
                    explorer = Explorer(snap, facts)
                    targets = suggested_rooms(explorer, doc["model"])
                    for target in targets:
                        if (
                            target in doc["packageAnalysis"]["floors"]
                            or target in snap.tree
                        ):
                            continue
                        progress(f"{label} · 解读目录职责 {target or '/'}")
                        run_analysis(
                            snap, facts, doc, cfg["model"], target, call, PROVIDER
                        )
                if shapes is not None:
                    scan = review_scan(
                        home,
                        key,
                        snap,
                        facts,
                        progress,
                        previous,
                        prev,
                        all_remaining,
                    )
                    fingerprint = scan["fingerprint"] if scan is not None else None
                    if review_only or fingerprint != (previous or {}).get(
                        "scanFingerprint"
                    ):
                        anchor = [
                            snap.commit,
                            (before or {}).get("version"),
                            cfg["model"],
                            cfg.get("baseUrl"),
                            "all" if all_remaining else kind == "smells-more",
                            fingerprint,
                        ]
                        if all_remaining:
                            run_key = hashlib.sha256(json_bytes(anchor)).hexdigest()
                            journal = smells.ReviewBatches(
                                home / "reviews" / key / run_key
                            )
                            recovery = {"journal": journal, "coverage": coverage}
                        else:
                            resume_path = home / "reviews" / (key + ".json")
                            cached = saved(resume_path) if resume_path.is_file() else {}
                            recovery = {
                                "resume": cached.get("partial")
                                if cached.get("anchor") == anchor
                                else None,
                                "checkpoint": lambda partial, path=resume_path, anchor=anchor: (
                                    atomic(
                                        path,
                                        json_bytes(
                                            {"anchor": anchor, "partial": partial}
                                        ),
                                    )
                                ),
                            }
                        doc["smellReport"] = smells.review(
                            snap,
                            facts,
                            shapes,
                            cfg["model"],
                            call,
                            scan=scan,
                            previous=previous
                            if kind in ("smells-more", "smells-all")
                            else None,
                            progress=progress,
                            all_remaining=all_remaining,
                            catalog=catalog,
                            **recovery,
                        )
                progress(f"{label} · 校验源码、Git blob 和行号")
                payload = materialize(snap, facts, doc)
                payloads[key] = payload
                records[key] = self.stage(
                    pid, spec, doc, payload, catalog=catalog, previous_folder=prev
                )
            if kind == "clone":
                progress("仓库已就绪，可以开始分析。", "done")
                return
            if kind == "project":
                records = {r["id"]: records[r["id"]] for r in conf["repos"]}
            if kind in ("room", *SMELL_JOBS):
                view = {k: old[k] for k in ("summary", "edges")}
            else:
                label = "项目架构"
                progress("汇总项目，核对跨仓关系的两侧依据")
                for key, rec in records.items():
                    if key not in payloads:
                        payloads[key] = saved(
                            self.folder(pid, key, rec["version"]) / "payload.json"
                        )
                view = intelligence.overview(conf["name"], payloads, call)
            release = {"id": uuid.uuid4().hex, "time": now(), "repos": records, **view}
            atomic(home / "published.json", json_bytes(release))
            if journal is not None:
                shutil.rmtree(journal.directory, ignore_errors=True)
            # The release makes the versions behind it history; keep a bounded amount of it.
            for key in records:
                self.prune(pid, key)
            progress(
                "整仓候选已全部复核，结果已发布。"
                if kind == "smells-all"
                else "校验通过，已发布架构视图。",
                "done",
            )
        except (
            ReaderError,
            ModelError,
            ValueError,
            KeyError,
            TypeError,
            OSError,
            subprocess.SubprocessError,
        ) as exc:
            progress(f"{label} · {explain(exc)[:400]}", "failed")
        except Exception:  # noqa: BLE001 -- persist an actionable job state on unexpected worker failure
            progress(f"{label} · 分析遇到意外错误，请检查本地服务日志。", "failed")
            import traceback

            traceback.print_exc()

    def ask(self, pid, data, on_event=None):
        conf = self.conf(pid)
        pub = self.publication(pid)
        rid = data.get("repo")
        require(pub["repos"], "此项目还没有已发布的分析")
        if rid:
            rec = pub["repos"].get(rid)
            require(
                rec and data.get("version") == rec["version"],
                "页面快照已更新，请刷新后提问",
            )
            selected = {rid: rec}
        else:
            require(data.get("version") == pub["id"], "项目快照已更新，请刷新后提问")
            selected = pub["repos"]
        question = data.get("question")
        require(
            isinstance(question, str) and 0 < len(question.strip()) <= 4000,
            "问题需要介于 1 至 4000 字",
        )
        history = data.get("history", [])
        selection = data.get("selection", {})
        require(
            isinstance(history, list) and isinstance(selection, dict), "无效对话上下文"
        )
        history = [
            {
                k: str(v)[:2200]
                for k, v in turn.items()
                if k in ("question", "answer", "selection")
            }
            for turn in history[-6:]
            if isinstance(turn, dict)
        ]
        selection = {
            k: str(v)[:800]
            for k, v in selection.items()
            if k
            in (
                "view",
                "node",
                "edge",
                "pkg",
                "room",
                "file",
                "group",
                "env",
                "stage",
                "smell",
                "label",
            )
        }
        cfg = self.relay.config()
        secret = cfg.get("secret", "")

        def emit(kind, title, detail=""):
            if on_event:
                on_event(
                    {
                        "kind": kind,
                        "title": clean(title, secret)[:260],
                        "detail": clean(detail, secret)[:2200],
                        "time": now(),
                    }
                )

        emit("stage", "载入本轮架构上下文", selection.get("label") or conf["name"])
        repos = {}
        for key, rec in selected.items():
            snap = Snapshot(self.home(pid) / "repos" / key, rec["commit"])
            repos[key] = (
                snap,
                saved(self.folder(pid, key, rec["version"]) / "payload.json"),
            )

        def call(prompt):
            seen = set()

            def item(kind, row):
                if (
                    kind == "checks"
                    and isinstance(row, dict)
                    and isinstance(row.get("focus"), str)
                ):
                    focus = clean(row["focus"], secret).strip()[:220]
                    if focus and focus not in seen and len(seen) < 2:
                        seen.add(focus)
                        emit("check", "Agent 查证摘要", focus)

            emit("stage", "请求模型核对证据", cfg["model"])
            with self.model_slots:
                result = retry_transient(
                    lambda: (
                        invoke(cfg, prompt, item)
                        if on_event and self.model_call is invoke
                        else self.model_call(cfg, prompt)
                    ),
                    lambda detail: emit("retry", "中转站临时错误", detail),
                )
            checks = result.get("checks")
            if isinstance(checks, list):
                for row in checks[:2]:
                    item("checks", row)
            return result

        result = intelligence.chat(
            conf["name"],
            repos,
            selection,
            question.strip(),
            history,
            call,
            project_view={k: pub[k] for k in ("summary", "edges")} if not rid else None,
            notify=emit,
        )
        result["answer"] = clean(result["answer"], secret)
        return result
