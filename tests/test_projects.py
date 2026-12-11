import json
import os
import subprocess
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

from archreader.projects import Projects, kept_step
from archreader.publication import initial
from test_intent import smallest_intent
from archreader.relay import ModelError, Relay
from archreader.store import ReaderError, Snapshot, atomic, json_bytes, saved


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
        # How the fixture answers: with a C3 node (so that "app" becomes a directory to
        # interpret), with more nodes than one review batch holds, with a query before
        # each final answer, and as a smell critic that dismisses everything.
        self.rooms = False
        self.nodes = 1
        self.probe = False
        self.critic = False
        self.reviewed = []
        self.fail_at = None
        # The relay failing on some calls: the step, the first of its calls to fail, how
        # many attempts in a row, and what it says.
        self.failing = None

    def step(self, prompt):
        """The interpretation a prompt belongs to, by the context it carries."""
        if "previousTurns" in prompt:
            return "chat"
        if prompt.startswith("根据多个仓库"):
            return "overview"
        for key, step in (
            ('{"candidates":', "smells"),
            ('[{"id":', "review"),
            ('{"room":', "room"),
            ('{"directory":', "taxonomy"),
            ('{"packages":', "system"),
        ):
            if line := next((s for s in prompt.splitlines() if s.startswith(key)), None):
                return step + (":" + json.loads(line)["room"] if step == "room" else "")
        return "other"

    def watch(self):
        """Route model calls through the fixture, recording the step and prompt of each.

        A call is cut off when its step is ``self.fail_at`` and as many calls of that step
        were made before as it names. The relay fails the calls ``self.failing`` names,
        with what it says there.
        """
        calls, prompts = [], []

        def model(cfg, prompt):
            step = self.step(prompt)
            calls.append(step)
            prompts.append(prompt)
            if self.fail_at and self.fail_at == (step, calls.count(step)):
                raise ModelError("模拟中转站中断")
            if self.failing:
                at, first, left, said = self.failing
                if step == at and left and calls.count(step) >= first:
                    self.failing[2] -= 1
                    raise ModelError(said)
            return self.model(cfg, prompt)

        self.app.model_call = model
        return calls, prompts

    @contextmanager
    def no_wait(self, retries="3"):
        """A run whose retries come at once: the wait before one is recorded, not slept.

        ``retries`` is what ``ARCHREADER_MODEL_RETRIES`` says during the run.
        """
        waits, pause = [], time.sleep

        def sleep(seconds):
            # A job is polled with short sleeps; only the wait before a retry is skipped.
            if seconds < 2:
                pause(seconds)
            else:
                waits.append(seconds)

        with (
            patch("archreader.relay.time.sleep", sleep),
            patch.dict(os.environ, {"ARCHREADER_MODEL_RETRIES": retries}),
        ):
            yield waits

    def cut_off(self, at, **answers):
        """Analyse a project that is cut off at ``at``; return its ID, the calls and prompts."""
        for name, value in answers.items():
            setattr(self, name, value)
        pid = self.make()
        calls, prompts = self.watch()
        self.fail_at = at
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "failed")
        self.fail_at = None
        return pid, calls, prompts

    def go_on(self, pid, calls, **options):
        calls.clear()
        self.app.start(pid, "project", **options)
        done = self.wait(pid)
        self.assertEqual(done["state"], "done", done["message"])
        return [e["message"] for e in done["events"]]

    def model(self, cfg, prompt):
        if self.hold:
            self.hold.wait(4)
        if self.fail_model:
            raise ModelError("模拟中转站中断")
        step = self.step(prompt)
        asked = [s for s in prompt.splitlines() if s.startswith('{"query":')]
        if self.probe and not asked and step not in ("chat", "overview", "smells"):
            # Look at one piece of source before answering; the host answers the query.
            return {"query": {"op": "read", "value": "app/api.py", "line": 1}}
        if step == "chat":
            ctx = json.loads(prompt.splitlines()[1])
            self.chat_rounds.append(ctx)
            return {
                "answer": "固定版本证据",
                "refs": [ctx["repos"][0]["sources"][0]["ref"]],
            }
        if step == "overview":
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
        if step == "smells":
            if self.critic:
                cards = json.loads(
                    next(s for s in prompt.splitlines() if s.startswith('{"candidates":'))
                )["candidates"]
                self.reviewed.extend(c["id"] for c in cards)
                return {"reviews": [{"id": c["id"], "verdict": "dismiss"} for c in cards]}
            raise AssertionError("no smell candidates were expected")
        if step.startswith("room:"):
            members = json.loads(
                next(s for s in prompt.splitlines() if s.startswith('{"room":'))
            )["members"]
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
        if step == "taxonomy":
            return {
                "taxonomy": [
                    {"name": "实现", "why": "提供接口"},
                    {"name": "辅助", "why": "辅助实现"},
                ]
            }
        if step == "review":
            nodes = json.loads(
                next(s for s in prompt.splitlines() if s.startswith('[{"id":'))
            )
            return {
                "nodes": [
                    {
                        "id": n["id"],
                        "description": "复核职责",
                        "boundary": "接口边界",
                        "ref": n["sources"][0]["ref"],
                    }
                    for n in nodes
                ]
            }
        ctx = json.loads(
            next(s for s in prompt.splitlines() if s.startswith('{"packages":'))
        )
        system = {
            "id": "system",
            "level": 1,
            "name": "工单系统",
            "description": "处理工单",
            "boundary": "工单",
            "ref": ctx["systemRef"],
        }
        if not self.rooms:
            return {"nodes": [system], "edges": []}
        # The C3 node rests on what was read in this conversation, or on a listed sample.
        read = json.loads(asked[-1])["answer"] if asked else None
        sample = next(e for e in ctx["examples"] if e["path"].startswith("app/"))
        return {
            "nodes": [
                system,
                *(
                    {
                        "id": f"container{i}",
                        "level": 2,
                        "name": f"容器 {i}",
                        "description": "运行容器",
                        "boundary": "容器",
                        "ref": ctx["systemRef"],
                    }
                    for i in range(self.nodes - 2)
                ),
                {
                    "id": "api",
                    "level": 3,
                    "name": "订单接口",
                    "description": "提供订单接口",
                    "boundary": "接口",
                    "ref": (read or sample)["ref"],
                },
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

    def test_chat_keeps_the_selection_of_the_intent_page(self):
        pid = self.make()
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "done")
        pub = self.app.publication(pid)
        rid, record = next(iter(pub["repos"].items()))
        picked = {
            "view": "intent",
            "intentStage": "4",
            "mechanism": "submit",
            "intentStep": "2",
            "concept": "ui",
            "topic": "once",
            "decision": "table-queue",
            "table": "orders",
            "fromTable": "queue_jobs",
            "toTable": "orders",
            "label": "设计意图 · 机制",
        }
        self.app.ask(
            pid,
            {
                "repo": rid,
                "version": record["version"],
                "question": "这一步为什么这样做？",
                "selection": {**picked, "junk": "left out", "from": "left out too"},
            },
        )
        card = self.chat_rounds[-1]["repos"][0]
        self.assertEqual(card["selection"], picked)
        # This publication carries no intent, so there is nothing of it to tell the model.
        self.assertNotIn("selectedIntent", card)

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

    def test_an_intent_in_a_curated_baseline_is_published_and_kept_by_later_jobs(self):
        # The baseline carries the design-intent layer beside the interpretation it was reviewed with.
        snapshot = Snapshot(self.sources[0], "HEAD")
        baseline = self.root / "profile"
        baseline.mkdir()
        (baseline / "analysis.json").write_text(
            json.dumps({**initial(snapshot, "client"), "intent": smallest_intent()}),
            encoding="utf8",
        )
        env = {"ARCHREADER_PROFILE": str(baseline)}
        with patch.dict(os.environ, env):
            pid = self.app.save(
                None, {"name": "柜台", "repos": [{"source": str(self.sources[0])}]}
            )["id"]
            self.assertEqual(self.wait(pid)["state"], "done")
            self.assertEqual(self.app.publication(pid)["repos"], {})
            for round_no in (1, 2):
                self.app.start(pid, "project")
                job = self.wait(pid)
                self.assertEqual(job["state"], "done", job.get("message"))
                (rid, record), = self.app.publication(pid)["repos"].items()
                payload = saved(self.app.folder(pid, rid, record["version"]) / "payload.json")
                self.assertIsNotNone(payload["model"])
                self.assertEqual(payload["commit"], snapshot.commit)
                self.assertEqual(payload["intent"]["mechanisms"][0]["title"], "卖一件")
        # Without the baseline the same repository publishes without an intent.
        with patch.dict(os.environ, {"ARCHREADER_PROFILE": ""}):
            other = self.app.save(
                None, {"name": "无基线", "repos": [{"source": str(self.sources[0])}]}
            )["id"]
            self.assertEqual(self.wait(other)["state"], "done")
            self.app.start(other, "project")
            self.assertEqual(self.wait(other)["state"], "done")
            (rid, record), = self.app.publication(other)["repos"].items()
            payload = saved(self.app.folder(other, rid, record["version"]) / "payload.json")
            self.assertNotIn("intent", payload)
        # A reviewed intent belongs to the commit it was read on. The next commit starts over.
        (self.sources[0] / "app/api.py").write_text("def orders():\n    return ['one']\n")
        run_git(self.sources[0], "commit", "-am", "one order")
        with patch.dict(os.environ, env):
            self.app.start(pid, "project")
            self.assertEqual(self.wait(pid)["state"], "done", self.app.job(pid).get("message"))
            (rid, record), = self.app.publication(pid)["repos"].items()
            moved = saved(self.app.folder(pid, rid, record["version"]) / "payload.json")
            self.assertEqual(moved["commit"], run_git(self.sources[0], "rev-parse", "HEAD"))
            self.assertNotIn("intent", moved)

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

    def test_cut_off_conversation_goes_on_with_the_prompt_it_was_sent(self):
        pid, calls, prompts = self.cut_off(("system", 2), rooms=True, probe=True)
        client, server = [r["id"] for r in self.app.conf(pid)["repos"]]
        self.assertEqual(calls, ["system", "system"])
        self.assertEqual(self.app.publication(pid)["repos"], {})
        draft = self.app.draft(pid, client)
        self.assertEqual(
            (draft["stage"], draft["base"], draft["rooms"], draft["smells"]),
            ("system", None, 0, False),
        )
        self.assertEqual(
            (draft["step"]["kind"], draft["step"]["calls"], len(draft["step"]["feedback"])),
            ("system", 1, 1),
        )
        self.assertIsNone(draft["analysis"]["model"])
        self.assertIsNone(self.app.draft(pid, server))
        row, = self.app.detail(pid)["unfinished"]
        self.assertEqual(
            (row["repo"], row["stage"], row["calls"], row["room"]),
            (client, "system", 1, None),
        )
        # The service may have been restarted since: the analysis is where the file left it.
        self.app = Projects(self.app.root, self.app.relay, self.app.model_call)
        asked = len(prompts)
        events = self.go_on(pid, calls)
        self.assertEqual(calls[0], "system")
        self.assertEqual(prompts[asked], prompts[asked - 1])
        self.assertIn(draft["step"]["feedback"][0], prompts[asked])
        # Only the repository that had not been started interprets a system architecture.
        self.assertEqual(calls.count("system"), 3)
        self.assertEqual(calls.count("room:"), 4)
        self.assertTrue(any("从系统架构解读继续" in e for e in events))
        release = self.app.publication(pid)
        analysis = saved(
            self.app.folder(pid, client, release["repos"][client]["version"])
            / "analysis.json"
        )
        # The excerpt read before the interruption is cited by the ref it was given then.
        read = json.loads(draft["step"]["feedback"][0])["answer"]["ref"]
        self.assertEqual(analysis["model"]["nodes"]["api"]["refs"], [read])
        self.assertIn(read, analysis["evidence"])
        self.assertIsNone(self.app.draft(pid, client))
        self.assertEqual(self.app.detail(pid)["unfinished"], [])

    def test_cut_off_directory_is_finished_and_the_earlier_ones_not_asked_again(self):
        pid, calls, prompts = self.cut_off(("room:app", 2), rooms=True, probe=True)
        client = self.app.conf(pid)["repos"][0]["id"]
        draft = self.app.draft(pid, client)
        self.assertEqual((draft["stage"], draft["rooms"]), ("rooms", 1))
        step = draft["step"]
        self.assertEqual((step["kind"], step["room"], step["calls"]), ("room", "app", 1))
        self.assertEqual(set(draft["analysis"]["packageAnalysis"]["floors"]), {""})
        asked = len(prompts)
        events = self.go_on(pid, calls)
        self.assertEqual(
            calls,
            ["room:app", "system", "system", "room:", "room:", "room:app", "room:app", "overview"],
        )
        self.assertEqual(prompts[asked], prompts[asked - 1])
        self.assertTrue(any("从目录 app 的职责解读继续" in e for e in events))
        release = self.app.publication(pid)
        analysis = saved(
            self.app.folder(pid, client, release["repos"][client]["version"])
            / "analysis.json"
        )
        self.assertEqual(set(analysis["packageAnalysis"]["floors"]), {"", "app"})
        self.assertIsNone(self.app.draft(pid, client))

    def test_directory_cut_off_before_its_first_answer_starts_that_directory_over(self):
        pid, calls, prompts = self.cut_off(("room:app", 1), rooms=True)
        client = self.app.conf(pid)["repos"][0]["id"]
        draft = self.app.draft(pid, client)
        self.assertEqual((draft["rooms"], draft["stage"]), (1, "rooms"))
        self.assertNotIn("step", draft)  # Nothing of that directory was asked yet.
        events = self.go_on(pid, calls)
        self.assertEqual(calls[:2], ["room:app", "system"])
        # The directory is asked from the start: nothing follows its context.
        self.assertTrue(prompts[3].splitlines()[-1].startswith('{"room":'))
        self.assertTrue(any("系统架构、1 个目录的职责已完成" in e for e in events))

    def test_cut_off_review_goes_on_with_its_open_batch(self):
        pid = self.make()
        calls, prompts = self.watch()
        self.rooms, self.nodes, self.probe = True, 8, True
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "done")
        client = self.app.conf(pid)["repos"][0]["id"]
        first = self.app.publication(pid)
        self.fail_at = ("review", 4)  # The first batch is reviewed, the second is open.
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "failed")
        self.fail_at = None
        draft = self.app.draft(pid, client)
        self.assertEqual(
            (draft["stage"], draft["base"]),
            ("review", first["repos"][client]["version"]),
        )
        self.assertEqual((draft["step"]["batch"], draft["step"]["calls"]), (1, 1))
        nodes = draft["analysis"]["model"]["nodes"]
        self.assertEqual(sum(n["description"] == "复核职责" for n in nodes.values()), 6)
        asked = len(prompts)
        self.go_on(pid, calls)
        # One batch is left for this repository; the other reviews its four.
        self.assertEqual(calls.count("review"), 5)
        self.assertEqual(calls[0], "review")
        self.assertEqual(prompts[asked], prompts[asked - 1])
        release = self.app.publication(pid)
        analysis = saved(
            self.app.folder(pid, client, release["repos"][client]["version"])
            / "analysis.json"
        )
        self.assertEqual(
            {n["description"] for n in analysis["model"]["nodes"].values()},
            {"复核职责"},
        )
        self.assertIn("review", analysis["generation"]["system"])
        self.assertIsNone(self.app.draft(pid, client))

    def test_cut_off_first_smell_review_goes_on_after_its_last_batch(self):
        source = self.sources[0]
        (source / "app/options.py").write_text(
            "".join(f"def option{i}(a,b,c,d,e,f): return {i}\n" for i in range(16))
        )
        (source / "app/lengthy.py").write_text(
            "".join(
                f"def lengthy{i}():\n" + "    x = 1\n" * 90 + "    return x\n"
                for i in range(4)
            )
        )
        run_git(source, "add", ".")
        run_git(source, "commit", "-m", "review candidates")
        pid = self.make()
        calls, _ = self.watch()
        self.critic = True
        # Whatever scanners this machine has, the candidates are the reader's own.
        tools = patch(
            "archreader.scanning.versions",
            return_value={"Lizard": None, "jscpd": None, "SonarJS": None},
        )
        with tools:
            self.fail_at = ("smells", 2)  # One batch is reviewed, the next is open.
            self.app.start(pid, "project")
            self.assertEqual(self.wait(pid)["state"], "failed")
            self.fail_at = None
            client = self.app.conf(pid)["repos"][0]["id"]
            draft = self.app.draft(pid, client)
            self.assertEqual(
                (draft["stage"], draft["smells"], draft["rooms"]),
                ("smells", False, 1),
            )
            decided = len(self.reviewed)
            self.assertEqual(decided, 3)
            events = self.go_on(pid, calls)
        # Only the batches after the first are asked; none of it is submitted again.
        self.assertEqual(calls[:3], ["smells", "smells", "system"])
        self.assertEqual(len(self.reviewed), len(set(self.reviewed)))
        self.assertGreater(len(self.reviewed), decided)
        self.assertTrue(any("已恢复上次通过源码校验的批次" in e for e in events))
        self.assertIsNone(self.app.draft(pid, client))

    def test_starting_over_discards_what_the_interrupted_analysis_kept(self):
        pid, calls, prompts = self.cut_off(("room:app", 2), rooms=True, probe=True)
        client = self.app.conf(pid)["repos"][0]["id"]
        reviews = self.app.home(pid) / "reviews"
        mine = reviews / (client + ".json")
        another = reviews / "another.json"
        # The batches reviewed for that commit go with it; other checkpoints stay.
        atomic(
            mine,
            json_bytes(
                {"anchor": [self.app.draft(pid, client)["commit"], "v"], "partial": {}}
            ),
        )
        atomic(another, json_bytes({"anchor": ["0" * 40, "v"], "partial": {}}))
        events = self.go_on(pid, calls, resume=False)
        self.assertEqual(calls.count("system"), 4)
        self.assertEqual(calls.count("room:"), 4)
        self.assertEqual(calls.count("room:app"), 4)
        self.assertEqual(prompts[6], prompts[0])
        self.assertTrue(any("已丢弃上次未完成的分析" in e for e in events))
        self.assertFalse(mine.exists())
        self.assertTrue(another.exists())
        self.assertEqual(self.app.detail(pid)["unfinished"], [])

    def test_unfinished_analysis_is_not_offered_once_its_publication_moved(self):
        pid = self.make()
        calls, _ = self.watch()
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "done")
        client, server = [r["id"] for r in self.app.conf(pid)["repos"]]
        first = self.app.publication(pid)
        self.fail_at = ("review", 2)  # The first repository is reviewed, the second is open.
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "failed")
        self.fail_at = None
        draft = self.app.draft(pid, client)
        self.assertEqual(
            (draft["base"], draft["stage"], draft["smells"]),
            (first["repos"][client]["version"], "release", True),
        )
        self.assertEqual(
            [r["repo"] for r in self.app.detail(pid)["unfinished"]], [client]
        )
        self.assertIsNone(self.app.draft(pid, server))
        self.assertEqual(self.app.publication(pid), first)
        # A directory job publishes that repository first: what was left is behind it now.
        self.app.start(pid, "room", client, "app")
        self.assertEqual(self.wait(pid)["state"], "done")
        self.assertNotEqual(
            self.app.publication(pid)["repos"][client], first["repos"][client]
        )
        self.assertIsNone(self.app.draft(pid, client))
        path = self.app.home(pid) / "drafts" / (client + ".json")
        atomic(path, json_bytes(draft))  # As if the file had been left behind.
        self.assertEqual(self.app.detail(pid)["unfinished"], [])
        calls.clear()
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "done")
        self.assertEqual(calls[0], "review")
        self.assertFalse(path.exists())

    def test_unfinished_analysis_that_cannot_be_continued_is_started_over(self):
        pid, calls, _ = self.cut_off(("system", 2), rooms=True, probe=True)
        client = self.app.conf(pid)["repos"][0]["id"]
        draft = self.app.draft(pid, client)
        path = self.app.home(pid) / "drafts" / (client + ".json")
        # A conversation out of calls is held again from its first call.
        atomic(path, json_bytes({**draft, "step": {**draft["step"], "calls": 7}}))
        self.assertEqual(
            [r["repo"] for r in self.app.detail(pid)["unfinished"]], [client]
        )
        events = self.go_on(pid, calls)
        self.assertEqual(calls[:2], ["system", "system"])
        self.assertTrue(any("从系统架构解读继续" in e for e in events))
        self.assertEqual(self.app.detail(pid)["unfinished"], [])

        def broken_analysis(draft):
            return {
                **draft,
                "analysis": {
                    **draft["analysis"],
                    "packageAnalysis": {"floors": {"nowhere": {}}, "notes": {}},
                },
            }

        def stray_conversation(draft):
            return {**draft, "step": {"kind": "system", "calls": "many", "feedback": []}}

        # A conversation this reader cannot go on with is not offered. What no longer
        # passes the checks made before publishing shows only when the run reaches it.
        for spoil, offered in ((stray_conversation, False), (broken_analysis, True)):
            pid, calls, _ = self.cut_off(("system", 2), rooms=True, probe=True)
            client = self.app.conf(pid)["repos"][0]["id"]
            path = self.app.home(pid) / "drafts" / (client + ".json")
            atomic(path, json_bytes(spoil(self.app.draft(pid, client))))
            self.assertEqual(bool(self.app.detail(pid)["unfinished"]), offered)
            events = self.go_on(pid, calls)
            self.assertEqual(calls[:2], ["system", "system"])
            self.assertTrue(any("已不适用" in e for e in events))
            self.assertFalse(path.exists())

    def test_cut_off_directory_with_many_members_keeps_its_closed_batches(self):
        source = self.sources[0]
        # More members than one batch holds, and enough for a plan of groups first.
        for i in range(30):
            (source / "app" / f"mod{i}.py").write_text(f"def run{i}():\n    return {i}\n")
        run_git(source, "add", ".")
        run_git(source, "commit", "-m", "modules")
        # Cut off while planning the groups, then in the first batch, then in the second:
        # each leaves what closed before it, and nothing of the call that was cut off.
        # (where it is cut off, whether the plan closed, batches closed, batches left)
        for at, planned, closed, left in (
            (("taxonomy", 1), False, None, 2),
            (("room:app", 1), True, 0, 2),
            (("room:app", 2), True, 1, 1),
        ):
            pid, calls, prompts = self.cut_off(at, rooms=True)
            client = self.app.conf(pid)["repos"][0]["id"]
            draft = self.app.draft(pid, client)
            if not planned:
                self.assertNotIn("step", draft)
            else:
                step = draft["step"]
                self.assertEqual(
                    (step["kind"], step["room"], step["taxonomy"], step["calls"]),
                    ("room", "app", ["实现", "辅助"], 0),
                )
                self.assertEqual(len(step.get("batches", [])), closed)
            self.go_on(pid, calls)
            release = self.app.publication(pid)
            analysis = saved(
                self.app.folder(pid, client, release["repos"][client]["version"])
                / "analysis.json"
            )
            floor = analysis["packageAnalysis"]["floors"]["app"]
            self.assertEqual(
                sorted(m for g in floor["groups"] for m in g["members"]),
                sorted([f"mod{i}.py" for i in range(30)] + ["api.py"]),
            )
            self.assertEqual(len(floor["groups"]), 1)
            self.assertEqual(analysis["generation"]["room:app"]["rounds"], 3)
            # The other repository, with one member, is asked once from the start.
            self.assertEqual(calls.count("room:app"), 1 + left)
            self.assertEqual(calls.count("taxonomy"), 0 if planned else 1)

    def test_directory_cut_off_again_as_it_was_continued_keeps_its_closed_batches(self):
        source = self.sources[0]
        for i in range(30):
            (source / "app" / f"mod{i}.py").write_text(f"def run{i}():\n    return {i}\n")
        run_git(source, "add", ".")
        run_git(source, "commit", "-m", "modules")
        pid, calls, prompts = self.cut_off(("room:app", 2), rooms=True)
        client = self.app.conf(pid)["repos"][0]["id"]
        # Continued, and cut off again in the call that goes on with the open directory.
        calls.clear()
        self.fail_at = ("room:app", 1)
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "failed")
        self.fail_at = None
        step = self.app.draft(pid, client)["step"]
        self.assertEqual(
            (step["room"], len(step["batches"]), step["calls"]), ("app", 1, 0)
        )
        self.go_on(pid, calls)
        # The second batch is asked again as it was cut off; the first is not asked again.
        self.assertEqual(prompts[5], prompts[4])
        batch = json.loads(
            next(s for s in prompts[5].splitlines() if s.startswith('{"room":'))
        )["members"]
        self.assertEqual(len(batch), 7)
        self.assertEqual(calls.count("room:app"), 2)  # The other repository's "app" too.
        release = self.app.publication(pid)
        analysis = saved(
            self.app.folder(pid, client, release["repos"][client]["version"])
            / "analysis.json"
        )
        floor = analysis["packageAnalysis"]["floors"]["app"]
        self.assertEqual(len([m for g in floor["groups"] for m in g["members"]]), 31)
        self.assertEqual(analysis["generation"]["room:app"]["rounds"], 3)

    def test_unchanged_analyses_are_not_read_again_for_every_project_listed(self):
        for _ in range(2):
            # The first repository is finished when the second is cut off.
            self.cut_off(("system", 2), rooms=True)
        # The workbench lists every project while a job runs: each file is read once.
        with patch("archreader.projects.saved", wraps=saved) as read:
            for _ in range(3):
                listed = [p["unfinished"] for p in self.app.list() if p["unfinished"]]
        self.assertEqual(
            [(len(rows), rows[0]["stage"]) for rows in listed], [(1, "release")] * 2
        )
        self.assertEqual(
            sum("drafts" in str(c.args[0]) for c in read.call_args_list), 2
        )

    def test_interrupted_analysis_is_finished_on_its_commit_however_the_branch_moved(self):
        pid, calls, prompts = self.cut_off(("room:app", 2), rooms=True, probe=True)
        client = self.app.conf(pid)["repos"][0]["id"]
        commit = self.app.draft(pid, client)["commit"]
        (self.sources[0] / "app/api.py").write_text("def orders():\n    return [1]\n")
        run_git(self.sources[0], "commit", "-am", "update")
        head = run_git(self.sources[0], "rev-parse", "HEAD")
        events = self.go_on(pid, calls)
        self.assertEqual(calls[0], "room:app")
        self.assertEqual(prompts[6], prompts[5])
        self.assertTrue(any("分支已有新提交" in e for e in events))
        self.assertEqual(self.app.publication(pid)["repos"][client]["commit"], commit)
        self.assertEqual(self.app.detail(pid)["unfinished"], [])
        # Nothing is left to continue: the next analysis takes the new commit.
        calls.clear()
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "done")
        self.assertEqual(self.app.publication(pid)["repos"][client]["commit"], head)
        self.assertEqual(calls[0], "system")

    def test_repository_whose_analysis_is_finished_only_waits_for_the_others(self):
        pid = self.make()
        calls, _ = self.watch()
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "done")
        first = self.app.publication(pid)
        client, server = [r["id"] for r in self.app.conf(pid)["repos"]]
        self.fail_at = ("review", 2)
        self.app.start(pid, "project")
        self.assertEqual(self.wait(pid)["state"], "failed")
        self.fail_at = None
        row, = self.app.detail(pid)["unfinished"]
        self.assertEqual(
            (row["repo"], row["stage"], row["smells"]), (client, "release", True)
        )
        # The finished repository is only staged again; the other goes on with its review.
        events = self.go_on(pid, calls)
        self.assertEqual(calls, ["review", "overview"])
        self.assertTrue(any("从校验与发布继续" in e for e in events))
        release = self.app.publication(pid)
        self.assertNotEqual(release["repos"][client], first["repos"][client])
        self.assertEqual(self.app.detail(pid)["unfinished"], [])

    def test_interrupted_analysis_survives_a_service_restart(self):
        pid, calls, _ = self.cut_off(("room:app", 2), rooms=True, probe=True)
        home = self.app.home(pid)
        atomic(home / "job.json", json_bytes({**self.app.job(pid), "state": "running"}))
        self.app = Projects(self.app.root, self.app.relay, self.app.model_call)
        self.assertEqual(
            (self.app.job(pid)["state"], self.app.job(pid)["message"]),
            ("failed", "本地服务已重启，可继续上次未完成的分析。"),
        )
        self.go_on(pid, calls)
        self.assertEqual(calls[0], "room:app")
        # With nothing to continue, the job can simply be run again.
        atomic(home / "job.json", json_bytes({**self.app.job(pid), "state": "running"}))
        self.app = Projects(self.app.root, self.app.relay, self.app.model_call)
        self.assertEqual(self.app.job(pid)["message"], "本地服务已重启，可重新运行此任务。")

    def test_editing_repositories_drops_only_what_no_longer_applies(self):
        pid, calls, _ = self.cut_off(("room:app", 2), rooms=True, probe=True)
        client, server = [r["id"] for r in self.app.conf(pid)["repos"]]
        client_source = str(self.sources[0])
        # Another project name, or another display name of the repository, changes nothing.
        self.app.save(pid, {"name": "改名", "repos": [{"source": client_source}]})
        self.assertEqual(self.wait(pid)["state"], "done")
        self.assertIsNotNone(self.app.draft(pid, client))
        self.app.save(
            pid,
            {"name": "改名", "repos": [{"source": client_source, "name": "前端"}, {"source": str(self.sources[1])}]},
        )
        self.assertEqual(self.wait(pid)["state"], "done")
        self.assertIsNotNone(self.app.draft(pid, client))
        self.assertEqual(
            [r["repo"] for r in self.app.detail(pid)["unfinished"]], [client]
        )
        # Another branch is another repository.
        self.app.save(
            pid,
            {"name": "改名", "repos": [{"source": client_source, "branch": "main"}, {"source": str(self.sources[1])}]},
        )
        self.assertEqual(self.wait(pid)["state"], "done")
        self.assertIsNone(self.app.draft(pid, client))
        self.assertEqual(self.app.detail(pid)["unfinished"], [])
        with self.assertRaisesRegex(ReaderError, "继续标志"):
            self.app.start(pid, "project", resume="no")

    def test_job_requests_choose_between_continuing_and_starting_over(self):
        import http.server
        import urllib.error
        import urllib.request

        from archreader.server import API, Handler

        class Local(Handler):
            site = None

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Local)
        server.projects = self.app
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        self.addCleanup(server.server_close)
        direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        def call(path, data=None):
            request = urllib.request.Request(
                f"http://127.0.0.1:{server.server_port}{API}{path}",
                data=json_bytes(data) if data is not None else None,
                headers={"Content-Type": "application/json", "X-Architecture-Reader": "1"},
            )
            try:
                with direct.open(request, timeout=10) as response:
                    return response.status, json.loads(response.read())
            except urllib.error.HTTPError as error:
                with error:
                    return error.code, json.loads(error.read())

        continued, calls, prompts = self.cut_off(("room:app", 2), rooms=True, probe=True)
        status, detail = call(f"projects/{continued}")
        self.assertEqual(status, 200)
        self.assertEqual(len(detail["unfinished"]), 1)
        self.assertEqual(
            call(f"projects/{continued}/jobs", {"kind": "project", "resume": "no"}),
            (400, {"error": "继续标志无效"}),
        )
        # Without the flag, or with it set, the analysis is continued.
        self.assertEqual(call(f"projects/{continued}/jobs", {"kind": "project"})[0], 202)
        self.assertEqual(self.wait(continued)["state"], "done")
        self.assertEqual(calls[6], "room:app")
        self.assertEqual(prompts[6], prompts[5])
        self.assertEqual(call(f"projects/{continued}")[1]["unfinished"], [])

        afresh, calls, prompts = self.cut_off(("room:app", 2), rooms=True, probe=True)
        self.assertEqual(
            call(f"projects/{afresh}/jobs", {"kind": "project", "resume": False})[0],
            202,
        )
        self.assertEqual(self.wait(afresh)["state"], "done")
        self.assertEqual(calls[6], "system")
        self.assertEqual(prompts[6], prompts[0])

    def test_a_call_that_fails_with_something_passing_is_sent_again_as_the_same_call(self):
        pid = self.make()
        calls, prompts = self.watch()
        self.rooms, self.probe = True, True
        self.failing = ["system", 2, 1, "中转站限流，请稍后重试。"]
        with self.no_wait() as waits:
            self.app.start(pid, "project")
            done = self.wait(pid)
        self.assertEqual(done["state"], "done", done["message"])
        # The call that asked for it sends the request again unchanged: the architecture
        # took the two calls it takes without the failure.
        self.assertEqual(calls[:3], ["system"] * 3)
        self.assertEqual(prompts[2], prompts[1])
        self.assertEqual(waits, [2])
        client = self.app.conf(pid)["repos"][0]["id"]
        release = self.app.publication(pid)
        analysis = saved(
            self.app.folder(pid, client, release["repos"][client]["version"])
            / "analysis.json"
        )
        self.assertEqual(analysis["generation"]["system"]["rounds"], 2)
        notes = [e["message"] for e in done["events"] if "正在重试" in e["message"]]
        self.assertEqual(len(notes), 1)
        self.assertTrue(
            notes[0].endswith(
                "第 2 次模型调用：中转站限流，请稍后重试。 正在重试本轮请求（第 1 次，共 3 次）。"
            )
        )
        # The next call goes on with the count: the retry was no call of its own.
        asked = [e["message"] for e in done["events"] if "次模型调用" in e["message"]]
        self.assertTrue(asked[asked.index(notes[0]) + 1].endswith("第 3 次模型调用"))
        self.assertIsNone(self.app.draft(pid, client))

    def test_only_a_failure_that_passes_with_time_is_sent_again(self):
        pid = self.make()
        calls, prompts = self.watch()
        self.failing = ["system", 1, 1, "中转站鉴权失败，请检查认证方式和密钥。"]
        with self.no_wait() as waits:
            self.app.start(pid, "project")
            failed = self.wait(pid)
        self.assertEqual(failed["state"], "failed")
        self.assertIn("鉴权失败", failed["message"])
        self.assertEqual((calls, waits), (["system"], []))
        self.assertFalse(any("正在重试" in e["message"] for e in failed["events"]))
        # With retries switched off, a failure that would pass is not sent again either.
        self.failing = ["system", 1, 1, "Claude Agent SDK 响应超时。"]
        calls.clear()
        with self.no_wait("0") as waits:
            self.app.start(pid, "project")
            failed = self.wait(pid)
        self.assertEqual(failed["state"], "failed")
        self.assertIn("响应超时", failed["message"])
        self.assertEqual((calls, waits), (["system"], []))

    def test_retries_that_ran_out_stop_the_job_and_it_goes_on_with_that_call(self):
        self.rooms, self.probe = True, True
        pid = self.make()
        calls, prompts = self.watch()
        self.failing = ["system", 2, 99, "模型响应超时，请稍后重试。"]
        with self.no_wait() as waits:
            self.app.start(pid, "project")
            failed = self.wait(pid)
        self.assertEqual(failed["state"], "failed")
        self.assertIn("响应超时", failed["message"])
        # The call before answered once. Then one attempt and three retries that each
        # wait longer, all of the same request.
        self.assertEqual(calls, ["system"] * 5)
        self.assertEqual(prompts[1:], [prompts[1]] * 4)
        self.assertEqual(waits, [2, 4, 8])
        client = self.app.conf(pid)["repos"][0]["id"]
        draft = self.app.draft(pid, client)
        # No attempt of the call that failed is kept: the next run sends it as it was.
        self.assertEqual(
            (draft["step"]["kind"], draft["step"]["calls"], len(draft["step"]["feedback"])),
            ("system", 1, 1),
        )
        self.failing = None
        asked = len(prompts)
        events = self.go_on(pid, calls)
        self.assertEqual(calls[0], "system")
        self.assertEqual(prompts[asked], prompts[asked - 1])
        self.assertIn(draft["step"]["feedback"][0], prompts[asked])
        self.assertEqual(calls.count("system"), 3)
        self.assertTrue(any("从系统架构解读继续" in e for e in events))
        self.assertIsNone(self.app.draft(pid, client))

    def test_a_smell_review_call_is_sent_again_by_one_retry_not_by_two(self):
        source = self.sources[0]
        (source / "app/options.py").write_text(
            "".join(f"def option{i}(a,b,c,d,e,f): return {i}\n" for i in range(16))
        )
        (source / "app/lengthy.py").write_text(
            "".join(
                f"def lengthy{i}():\n" + "    x = 1\n" * 90 + "    return x\n"
                for i in range(4)
            )
        )
        run_git(source, "add", ".")
        run_git(source, "commit", "-m", "review candidates")
        pid = self.make()
        calls, _ = self.watch()
        self.critic = True
        # Whatever scanners this machine has, the candidates are the reader's own.
        tools = patch(
            "archreader.scanning.versions",
            return_value={"Lizard": None, "jscpd": None, "SonarJS": None},
        )
        # The relay goes down for good while the second batch is reviewed.
        self.failing = [
            "smells",
            2,
            99,
            "中转站上游暂不可用，请稍后重试或在模型设置中更换模型。",
        ]
        with tools, self.no_wait() as waits:
            self.app.start(pid, "project")
            failed = self.wait(pid)
            self.assertEqual(failed["state"], "failed")
            # The first batch was asked once, the second four times: the review leaves
            # the retry to the call instead of retrying around it a second time.
            self.assertEqual(calls.count("smells"), 5)
            self.assertEqual(waits, [2, 4, 8])
            decided = len(self.reviewed)
            self.assertEqual(decided, 3)
            self.failing = None
            events = self.go_on(pid, calls)
        # Only the batches after the first are asked; none of it is submitted again.
        self.assertEqual(calls[:3], ["smells", "smells", "system"])
        self.assertEqual(len(self.reviewed), len(set(self.reviewed)))
        self.assertGreater(len(self.reviewed), decided)
        self.assertTrue(any("已恢复上次通过源码校验的批次" in e for e in events))
