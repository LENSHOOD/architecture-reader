import json
import os
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from archreader.projects import Projects
from archreader.relay import ModelError, Relay
from archreader.store import ReaderError, atomic, json_bytes, saved


def run_git(repo, *args):
    return subprocess.run(
        [
            "git",
            "-C",
            str(repo),
            "-c",
            "user.name=Reader Test",
            "-c",
            "user.email=test@localhost",
            "-c",
            "commit.gpgsign=false",
            *args,
        ],
        capture_output=True,
        check=True,
        text=True,
    ).stdout.strip()


class ProjectFlow(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.sources = []
        for name in ("client", "server"):
            repo = self.root / name
            repo.mkdir()
            run_git(repo, "init", "-b", "main")
            (repo / "app").mkdir()
            (repo / "app/api.py").write_text("def orders():\n    return []\n")
            (repo / "README.md").write_text(f"# {name}\nWork order API\n")
            run_git(repo, "add", ".")
            run_git(repo, "commit", "-m", "initial")
            self.sources.append(repo)
        relay = Relay(self.root / "private/config.json")
        relay.save(
            {
                "mode": "custom",
                "model": "fixture",
                "baseUrl": "https://relay.example",
                "auth": "key",
                "secret": "fixture-secret",
            }
        )
        self.app = Projects(self.root / "projects", relay, self.model)
        self.hold = None
        self.fail_model = False
        self.chat_rounds = []

    def model(self, cfg, prompt):
        if self.hold:
            self.hold.wait(4)
        if self.fail_model:
            raise ModelError("模拟中转站中断")
        if "previousTurns" in prompt:
            ctx = json.loads(prompt.splitlines()[1])
            self.chat_rounds.append(ctx)
            return {
                "answer": "固定版本证据",
                "refs": [ctx["repos"][0]["sources"][0]["ref"]],
            }
        if prompt.startswith("根据多个仓库"):
            a, b = json.loads(prompt.splitlines()[1])["repos"]
            return {
                "summary": "两个协作仓库",
                "edges": [
                    {
                        "from": a["id"],
                        "to": b["id"],
                        "label": "GET orders",
                        "fromRef": a["sources"][0]["ref"],
                        "toRef": b["sources"][0]["ref"],
                    }
                ],
            }
        if line := next(
            (s for s in prompt.splitlines() if s.startswith('{"room":')), None
        ):
            members = json.loads(line)["members"]
            return {
                "groups": [
                    {
                        "name": "实现",
                        "why": "提供接口",
                        "members": [
                            {
                                "name": m["name"],
                                "why": "实现接口",
                                "ref": m["sample"]["ref"],
                            }
                            for m in members
                        ],
                    }
                ]
            }
        if line := next(
            (s for s in prompt.splitlines() if s.startswith('[{"id":')), None
        ):
            return {
                "nodes": [
                    {
                        "id": n["id"],
                        "description": "复核职责",
                        "boundary": "接口边界",
                        "ref": n["sources"][0]["ref"],
                    }
                    for n in json.loads(line)
                ]
            }
        ctx = json.loads(
            next(s for s in prompt.splitlines() if s.startswith('{"packages":'))
        )
        return {
            "nodes": [
                {
                    "id": "system",
                    "level": 1,
                    "name": "工单系统",
                    "description": "处理工单",
                    "boundary": "工单",
                    "ref": ctx["systemRef"],
                }
            ],
            "edges": [],
        }

    def wait(self, pid):
        stop = time.monotonic() + 12
        while time.monotonic() < stop:
            job = self.app.job(pid)
            if job["state"] not in ("running", "queued"):
                return job
            time.sleep(0.03)
        self.fail("作业未结束")

    def make(self):
        p = self.app.save(
            None, {"name": "工单", "repos": [{"source": str(r)} for r in self.sources]}
        )
        self.assertEqual(self.wait(p["id"])["state"], "done")
        return p["id"]

    def test_atomic_multi_repo_release_and_retry(self):
        pid = self.make()
        self.assertEqual(self.app.publication(pid)["repos"], {})
        detail = self.app.detail(pid)
        self.assertEqual(len(detail["repos"]), 2)
        for repo in detail["repos"]:
            clone = Path(repo["directory"])
            self.assertTrue(clone.is_relative_to(self.root / "projects" / pid))
            self.assertTrue((clone / ".git").is_dir())
        self.hold = threading.Event()
        self.app.start(pid, "project")
        with self.assertRaisesRegex(ReaderError, "任务"):
            self.app.start(pid, "project")
        self.hold.set()
        self.assertEqual(self.wait(pid)["state"], "done")
        self.hold = None
        first = self.app.publication(pid)
        self.assertEqual(len(first["repos"]), 2)
        self.assertEqual(len(first["edges"]), 1)
        rid = detail["repos"][0]["id"]
        version = first["repos"][rid]["version"]
        folder = self.app.folder(pid, rid, version)
        self.assertIn("架构问答", (folder / "index.html").read_text())
        self.assertEqual(
            saved(folder / "analysis.json")["generation"]["system"]["provider"],
            "Claude Agent SDK",
        )
        self.fail_model = True
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "failed")
        self.assertEqual(first, self.app.publication(pid))
        self.fail_model = False
        (self.sources[0] / "app/api.py").write_text("def orders():\n    return [1]\n")
        run_git(self.sources[0], "commit", "-am", "update")
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "done")
        second = self.app.publication(pid)
        self.assertEqual(
            second["repos"][rid]["commit"],
            run_git(self.sources[0], "rev-parse", "HEAD"),
        )
        self.assertNotEqual(
            first["repos"][rid]["commit"], second["repos"][rid]["commit"]
        )
        self.assertTrue(folder.is_dir())
        self.assertEqual(
            run_git(Path(detail["repos"][0]["directory"]), "rev-parse", "HEAD"),
            second["repos"][rid]["commit"],
        )
        with self.assertRaisesRegex(ReaderError, "快照已更新"):
            self.app.ask(pid, {"repo": rid, "version": version, "question": "旧版本？"})
        ctx = {
            "repo": rid,
            "version": second["repos"][rid]["version"],
            "question": "当前包？",
            "selection": {"node": "system", "pkg": "app", "room": "app"},
        }
        response = self.app.ask(pid, ctx)
        proof = response["sources"][0]
        self.assertEqual(proof["commit"], second["repos"][rid]["commit"])
        self.assertTrue(proof["lines"])
        self.app.ask(
            pid,
            {
                **ctx,
                "question": "还有呢？",
                "history": [{"question": "当前包？", "answer": response["answer"]}],
            },
        )
        self.assertEqual(
            self.chat_rounds[-1]["previousTurns"][0]["answer"], response["answer"]
        )
        self.app.start(pid, "room", rid, "app")
        self.assertEqual(self.wait(pid)["state"], "done")
        final = self.app.publication(pid)
        self.assertEqual(final["edges"], second["edges"])
        self.assertEqual(final["repos"][rid]["commit"], second["repos"][rid]["commit"])

    def test_source_file_is_bound_to_published_commit(self):
        pid = self.make()
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "done")
        publication = self.app.publication(pid)
        rid = next(iter(publication["repos"]))
        version = publication["repos"][rid]["version"]
        source = self.app.source_file(pid, rid, version, "app/api.py", 2)
        self.assertEqual(source["commit"], publication["repos"][rid]["commit"])
        self.assertEqual(source["path"], "app/api.py")
        self.assertEqual(source["line"], 2)
        self.assertEqual(source["lines"][0], "def orders():")
        with self.assertRaisesRegex(ReaderError, "源码路径无效"):
            self.app.source_file(pid, rid, version, "../README.md")
        with self.assertRaisesRegex(ReaderError, "源码路径不存在"):
            self.app.source_file(pid, rid, version, "app/missing.py")
        with self.assertRaisesRegex(ReaderError, "源码行号超出"):
            self.app.source_file(pid, rid, version, "app/api.py", 99)

    def test_chat_records_only_observed_per_turn_activity(self):
        pid = self.make()
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "done")
        pub = self.app.publication(pid)
        rid, record = next(iter(pub["repos"].items()))
        request = {
            "repo": rid,
            "version": record["version"],
            "question": "订单实现？",
            "selection": {"pkg": "app"},
        }
        responses = iter(
            [
                {"query": {"repo": rid, "op": "read", "value": "wrong.py"}},
                {
                    "checks": [
                        {"focus": "核对 orders 的实现", "thinking": "not-public"}
                    ],
                    "query": {"repo": rid, "op": "locate", "value": "orders"},
                },
                {
                    "query": {
                        "repo": rid,
                        "op": "read",
                        "value": "app/api.py",
                        "line": 1,
                    }
                },
            ]
        )

        def scripted(cfg, prompt):
            result = next(responses, None)
            if result:
                return result
            source = json.loads(
                next(
                    line
                    for line in reversed(prompt.splitlines())
                    if line.startswith('{"query":')
                )
            )["result"]
            return {"answer": "订单", "refs": [source["ref"]]}

        self.app.model_call = scripted
        events = []
        answer = self.app.ask(pid, request, events.append)
        self.assertEqual(answer["sources"][0]["path"], "app/api.py")
        self.assertIn("retry", [e["kind"] for e in events])
        self.assertIn("tool-error", [e["kind"] for e in events])
        self.assertTrue(
            any(e["kind"] == "check" and "orders" in e["detail"] for e in events)
        )
        self.assertTrue(
            any(
                e["kind"] == "result" and "orders · app/api.py:1" in e["detail"]
                for e in events
            )
        )
        self.assertEqual(events[-1]["kind"], "validation")
        self.assertNotIn("not-public", str(events))
        self.app.model_call = self.model
        direct = []
        self.app.ask(pid, {**request, "selection": {"node": "system"}}, direct.append)
        self.assertIn("context", [e["kind"] for e in direct])
        self.assertNotIn("Agent 调用", str(direct))
        self.assertNotIn("wrong.py", str(direct))

    def test_full_smell_review_resumes_against_published_candidates(self):
        source = self.sources[0]
        (source / "app/options.py").write_text(
            "".join(f"def option{i}(a,b,c,d,e,f): return {i}\n" for i in range(16))
        )
        run_git(source, "add", ".")
        run_git(source, "commit", "-m", "review candidates")
        pid = self.make()
        decided = []

        def model(cfg, prompt):
            line = next(
                (s for s in prompt.splitlines() if s.startswith('{"candidates":')), None
            )
            if not line:
                return self.model(cfg, prompt)
            cards = json.loads(line)["candidates"]
            self.assertLessEqual(len(cards), 3)
            reviews = []
            for i, card in enumerate(cards):
                cid = card["id"]
                self.assertNotIn(
                    cid, decided, "a confirmed or dismissed candidate was resubmitted"
                )
                decided.append(cid)
                proof = (
                    {
                        "verdict": "report",
                        "confidence": "high",
                        "refs": [s["ref"] for s in card["samples"]],
                        "observation": "参数共同传递",
                        "impact": "签名联动",
                        "action": "按职责组合参数",
                    }
                    if i == 0
                    else {"verdict": "dismiss"}
                )
                reviews.append({"id": cid, **proof})
            return {"reviews": reviews}

        self.app.model_call = model
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "done")
        before = self.app.publication(pid)
        rid, other = [r["id"] for r in self.app.conf(pid)["repos"]]
        rec = before["repos"][rid]
        version = rec["version"]
        folder = self.app.folder(pid, rid, version)
        report = saved(folder / "analysis.json")["smellReport"]
        base = len(report["reviewed"])
        total = sum(r["candidates"] for r in report["rules"])
        self.assertGreater(total - base, 6)
        self.assertTrue(0 < len(report["findings"]) < base)
        self.assertTrue((folder / "scan.json").is_file())
        first_catalog = saved(folder / "candidates.json")
        first_groups = first_catalog["groups"]
        self.assertEqual(first_catalog["version"], version)
        self.assertEqual(len(first_groups), total)
        self.assertEqual(
            {r["id"] for r in first_groups if r["status"] == "confirmed"},
            {f["id"] for f in report["findings"]},
        )
        self.assertEqual(
            {r["id"] for r in first_groups if r["status"] != "pending"},
            set(report["reviewed"]),
        )
        # Older published versions lack the index. Rebuild using only this version's inputs.
        (folder / "candidates.json").unlink()
        # The shared scan cache is disposable, unlike the version-bound archive.
        (
            self.app.home(pid)
            / "scans"
            / rid
            / "reports"
            / (report["scanFingerprint"] + ".json")
        ).unlink()
        with (
            patch(
                "archreader.projects.scanning.scan",
                side_effect=AssertionError("unexpected scan"),
            ),
            patch.object(
                self.app,
                "model_call",
                side_effect=AssertionError("unexpected model call"),
            ),
        ):
            self.assertEqual(
                saved(self.app.candidate_file(pid, rid, version)), first_catalog
            )
            with patch(
                "archreader.projects.compiler",
                side_effect=AssertionError("rebuilt twice"),
            ):
                row = first_groups[0]
                source_site = self.app.candidate_excerpt(
                    pid, rid, version, row["id"], 0
                )
                self.assertEqual(source_site["blob"], row["sites"][0]["blob"])
                self.assertEqual(source_site["line"], row["sites"][0]["start"])
        self.assertEqual(self.app.publication(pid), before)
        for stale in (None, "old"):
            with self.assertRaisesRegex(ReaderError, "快照已更新"):
                self.app.start(pid, "smells-all", rid, expected=stale)
        (source / "later.py").write_text("x = 1\n")
        run_git(source, "add", ".")
        run_git(source, "commit", "-m", "new remote head")
        waiting, release = threading.Event(), threading.Event()

        def disconnect(cfg, prompt):
            if len(decided) > base:
                waiting.set()
                release.wait(4)
                raise ModelError("模拟中转站中断")
            return model(cfg, prompt)

        with patch(
            "archreader.projects.scanning.scan",
            side_effect=AssertionError("unexpected rescan"),
        ):
            self.app.model_call = disconnect
            self.app.start(pid, "smells-all", rid, expected=version)
            try:
                self.assertTrue(waiting.wait(8))
                saved_progress = {
                    "reviewed": base + 3,
                    "total": total,
                    "remaining": total - base - 3,
                }
                self.assertEqual(self.app.job(pid)["reviewProgress"], saved_progress)
                with self.assertRaisesRegex(ReaderError, "任务在运行"):
                    self.app.start(pid, "smells-all", rid, expected=version)
                self.assertEqual(self.app.publication(pid), before)
            finally:
                release.set()
            failed = self.wait(pid)
            self.assertEqual(failed["state"], "failed")
            self.assertEqual(failed["reviewProgress"], saved_progress)
            self.app = Projects(self.app.root, self.app.relay, model)
            self.app.start(pid, "smells-all", rid, expected=version)
            done = self.wait(pid)
            self.assertEqual(done["state"], "done", done["message"])
            self.assertEqual(
                done["reviewProgress"],
                {"reviewed": total, "total": total, "remaining": 0},
            )
            after = self.app.publication(pid)
            self.assertEqual(before["repos"][other], after["repos"][other])
            self.assertEqual(before["edges"], after["edges"])
            final = after["repos"][rid]
            self.assertEqual(final["commit"], rec["commit"])
            self.assertNotEqual(final["version"], version)
            result = saved(
                self.app.folder(pid, rid, final["version"]) / "analysis.json"
            )["smellReport"]
            self.assertEqual(set(result["reviewed"]), set(decided))
            self.assertEqual(
                result["findings"][: len(report["findings"])], report["findings"]
            )
            self.assertEqual(len(decided), total)
            final_catalog = saved(self.app.candidate_file(pid, rid, final["version"]))
            self.assertTrue(
                (self.app.folder(pid, rid, final["version"]) / "scan.json").samefile(
                    folder / "scan.json"
                )
            )
            self.assertEqual(final_catalog["version"], final["version"])
            self.assertEqual(
                {r["id"] for r in final_catalog["groups"]}, set(result["reviewed"])
            )
            self.assertNotIn("pending", {r["status"] for r in final_catalog["groups"]})
            self.assertEqual(
                saved(self.app.candidate_file(pid, rid, version)), first_catalog
            )
            self.app.start(pid, "smells-all", rid, expected=final["version"])
            self.assertEqual(self.wait(pid)["state"], "done")
            self.assertEqual(self.app.publication(pid), after)

    def test_each_release_keeps_a_bounded_history_of_snapshots(self):
        pid = self.make()
        with patch.dict(os.environ, {"ARCHREADER_KEEP_SNAPSHOTS": "2"}):
            self.app.start(pid, "project")
            self.assertEqual(self.wait(pid)["state"], "done")
            first = self.app.publication(pid)
            rid, other = [repo["id"] for repo in self.app.conf(pid)["repos"]]
            history = self.app.home(pid) / "snapshots" / rid

            def versions():
                return sorted(folder.name for folder in history.iterdir())

            self.assertEqual(len(versions()), 1)
            for _ in range(2):
                self.app.start(pid, "room", rid, "app")
                self.assertEqual(self.wait(pid)["state"], "done")
            latest = self.app.publication(pid)
            self.assertEqual(len(versions()), 2)
            self.assertIn(latest["repos"][rid]["version"], versions())
            self.assertNotIn(first["repos"][rid]["version"], versions())
            # The repository the job did not touch keeps its own version.
            self.assertEqual(latest["repos"][other], first["repos"][other])

    def test_prune_keeps_the_published_version_and_clears_interrupted_work(self):
        pid = self.make()
        rid = self.app.conf(pid)["repos"][0]["id"]
        history = self.app.home(pid) / "snapshots" / rid
        stamps = {}
        for index in range(5):
            version = f"{index:032x}"
            folder = history / version
            folder.mkdir(parents=True)
            (folder / "payload.json").write_text("{}")
            os.utime(folder / "payload.json", (1000 + index, 1000 + index))
            stamps[version] = index
        leftover = history / ("f" * 32)
        leftover.mkdir()
        (history / "notes.txt").write_text("not a version")
        # Zero keeps every version; a folder that never became one is still cleared.
        self.assertEqual(self.app.prune(pid, rid, keep=0), ["f" * 32])
        self.assertEqual(len(list(history.iterdir())), 6)
        # The publication names the oldest version, which must survive any setting.
        atomic(
            self.app.home(pid) / "published.json",
            json.dumps({"id": "p", "repos": {rid: {"version": "0" * 32}}, "summary": "", "edges": []}).encode(),
        )
        self.assertEqual(self.app.prune(pid, rid, keep=3), [f"{1:032x}"])
        self.assertEqual(
            sorted(folder.name for folder in history.iterdir()),
            sorted([f"{index:032x}" for index in (0, 2, 3, 4)] + ["notes.txt"]),
        )
        self.assertTrue((history / "notes.txt").is_file())
        with self.assertRaisesRegex(ReaderError, "仓库 ID"):
            self.app.prune(pid, "../elsewhere")

    def test_seed_publishes_physical_facts_without_a_model_and_runs_once(self):
        def unexpected(cfg, prompt):
            raise AssertionError("a seeded project must be readable before any model runs")

        app = Projects(self.root / "seeded", self.app.relay, unexpected)
        app.seed(self.sources[0], "种子项目")
        (project,) = app.list()
        self.assertEqual((project["name"], project["job"]["state"]), ("种子项目", "idle"))
        (rid, record), = project["published"]["repos"].items()
        folder = app.folder(project["id"], rid, record["version"])
        self.assertIn("代码城市", (folder / "index.html").read_text())
        self.assertIsNone(saved(folder / "analysis.json")["model"])
        self.assertEqual(
            saved(folder / "payload.json")["commit"],
            run_git(self.sources[0], "rev-parse", "HEAD"),
        )
        # Restarting with the same repository, or naming one that does not exist, adds nothing.
        app.seed(self.sources[0])
        with self.assertRaisesRegex(ReaderError, "不存在"):
            app.seed(self.root / "missing")
        self.assertEqual([p.name for p in (self.root / "seeded").iterdir()], [project["id"]])

    def test_credential_stays_server_side_and_origin_scoped(self):
        settings = self.app.relay.public()
        self.assertNotIn("secret", settings)
        self.assertNotIn("fixture-secret", json.dumps(settings))
        self.assertEqual(self.app.relay.path.stat().st_mode & 0o777, 0o600)
        self.app.relay.save({**settings, "model": "another", "secret": ""})
        with self.assertRaisesRegex(ReaderError, "密钥"):
            self.app.relay.save(
                {**settings, "baseUrl": "https://elsewhere.example", "secret": ""}
            )
        self.assertNotIn("fixture-secret", json.dumps(self.app.list()))
