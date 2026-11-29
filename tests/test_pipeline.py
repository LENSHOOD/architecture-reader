import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.request import urlopen
from unittest.mock import patch

from archreader import index
from archreader.agent import Explorer, run_analysis
from archreader.index import ROOT, compiler
from archreader.object_refs import compile_objects
from archreader.publication import initial, materialize, publish
from archreader.store import ReaderError, Snapshot, atomic, json_bytes


class PipelineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.repo = Path(self.tmp.name)
        self.git("init", "-q")
        for path, text in {
            "src/shop/cart/cart.py": "from shop.tax import sale, vat\n\nclass Cart:\n    pass\n",
            "src/shop/tax/sale.py": "class Sale:\n    pass\n",
            "src/shop/tax/vat.py": "class Tax:\n    pass\n",
            "ui/a.ts": 'export const display = () => "</script>";\n',
            "ui/b.ts": "import {display} from './a';\nexport function run() { return display(); }\n",
            ".github/workflows/build.yml": "name: Build\non: push\n",
        }.items():
            target = self.repo / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text)
        self.git("add", ".")
        self.git("commit", "-qm", "initial")
        self.snapshot = Snapshot(self.repo, "HEAD")
        self.facts = compiler(self.snapshot, False)
        self.doc = initial(self.snapshot, "Shop")

    def git(self, *args):
        return subprocess.run(
            [
                "git",
                "-C",
                self.repo,
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@localhost",
                "-c",
                "commit.gpgsign=false",
                *args,
            ],
            capture_output=True,
            check=True,
        )

    def test_wide_workspace_selects_hub_and_documents_core_flow(self):
        from archreader.discovery import suggested_rooms

        (self.repo / "docs").mkdir()
        (self.repo / "docs/architecture.md").write_text(
            "# Architecture\nOne order reaches the domain via settleOrder().\n"
        )
        for i in range(14):
            pkgdir = self.repo / "packages" / f"area{i}"
            pkgdir.mkdir(parents=True)
            (pkgdir / "package.json").write_text(json.dumps({"name": f"area{i}"}))
            (pkgdir / "index.ts").write_text(
                "export function settleOrder() {}"
                if i == 13
                else f"export const Button{i}=1"
            )
        (self.repo / "package.json").write_text(
            '{"name":"shop","workspaces":["packages/*"]}'
        )
        self.git("add", ".")
        self.git("commit", "-qm", "workspace with a documented use case")
        snap = Snapshot(self.repo, "HEAD")
        x = Explorer(snap, compiler(snap, False))
        ctx = x.architecture_context()
        self.assertIn("packages/area13/index.ts", {e["path"] for e in ctx["examples"]})
        self.assertIn(
            "docs/architecture.md", {e["path"] for e in ctx["architectureGuides"]}
        )
        self.assertIn("packages", suggested_rooms(x, {"nodes": {}}))

    def test_object_index_is_versioned_and_managed_publish_externalizes_it(self):
        payload = materialize(self.snapshot, self.facts, self.doc)
        index = payload["objectIndex"]
        self.assertEqual(index["schema"], 1)
        self.assertEqual(index["kind"], "object-uses")
        self.assertEqual(index["commit"], self.snapshot.commit)
        self.assertIsInstance(index["refs"], dict)
        self.assertIsInstance(index["fields"], dict)

        managed = Path(self.tmp.name) / "managed"
        repo = managed / "repos" / "shop"
        shutil.copytree(self.repo, repo)
        folder = managed / "snapshots" / "shop" / "version-1"
        output = folder / "index.html"
        payload["workspace"] = {
            "project": "demo",
            "repo": "shop",
            "version": "version-1",
        }
        publish(payload, output)
        cache = folder / "object-index-v1.json"
        self.assertTrue(cache.is_file())
        self.assertNotIn(b'"objectIndex":', output.read_bytes())
        self.assertIn(b'"objectIndexUrl":"object-index-v1.json?v=version-1"', output.read_bytes())
        self.assertEqual(json.loads(cache.read_text())["commit"], self.snapshot.commit)

    def test_managed_stage_persists_compact_payload(self):
        from archreader.projects import Projects

        payload = materialize(self.snapshot, self.facts, self.doc)
        root = Path(self.tmp.name) / "projects"
        app = Projects(root)
        spec = {
            "id": "shop",
            "name": "Shop",
            "source": str(self.repo),
            "branch": "",
        }
        record = app.stage("demo", spec, self.doc, payload)
        folder = app.folder("demo", "shop", record["version"])
        stored = json.loads((folder / "payload.json").read_text())
        self.assertNotIn("objectIndex", stored)
        self.assertEqual(stored["objectIndexSchema"], 1)
        self.assertIn("objectIndexUrl", stored)
        self.assertTrue((folder / "object-index-v1.json").is_file())

    def test_legacy_object_cache_is_migrated_and_bound_to_commit(self):
        payload = materialize(self.snapshot, self.facts, self.doc)
        index = payload.pop("objectIndex")
        managed = Path(self.tmp.name) / "managed"
        folder = managed / "snapshots" / "shop" / "version-1"
        output = folder / "index.html"
        payload["workspace"] = {"project": "demo", "repo": "shop", "version": "version-1"}
        folder.mkdir(parents=True)
        (folder / "object-uses-v1.json").write_text(
            json.dumps({"refs": index["refs"], "fields": index["fields"]})
        )
        publish(payload, output)
        migrated = json.loads((folder / "object-index-v1.json").read_text())
        self.assertEqual(migrated["schema"], 1)
        self.assertEqual(migrated["kind"], "object-uses")
        self.assertEqual(migrated["commit"], self.snapshot.commit)
        self.assertNotIn(b'"objectIndex":', output.read_bytes())

    def test_stale_object_cache_is_rebuilt_from_the_matching_repository(self):
        payload = materialize(self.snapshot, self.facts, self.doc)
        payload.pop("objectIndex")
        managed = Path(self.tmp.name) / "managed"
        repo = managed / "repos" / "shop"
        shutil.copytree(self.repo, repo)
        folder = managed / "snapshots" / "shop" / "version-1"
        output = folder / "index.html"
        payload["workspace"] = {"project": "demo", "repo": "shop", "version": "version-1"}
        folder.mkdir(parents=True)
        (folder / "object-index-v1.json").write_text(
            json.dumps({"schema": 1, "kind": "object-uses", "commit": "stale", "refs": {}, "fields": {}})
        )
        publish(payload, output)
        current = json.loads((folder / "object-index-v1.json").read_text())
        self.assertEqual(current["commit"], self.snapshot.commit)
        self.assertIn(b'"objectIndexUrl":"object-index-v1.json?v=version-1"', output.read_bytes())

    def test_missing_managed_object_index_keeps_file_level_fallback(self):
        payload = materialize(self.snapshot, self.facts, self.doc)
        payload.pop("objectIndex")
        managed = Path(self.tmp.name) / "managed"
        folder = managed / "snapshots" / "shop" / "version-1"
        output = folder / "index.html"
        payload["workspace"] = {"project": "demo", "repo": "shop", "version": "version-1"}
        publish(payload, output)
        html = output.read_bytes()
        self.assertNotIn(b'"objectIndexUrl"', html)
        self.assertNotIn(b'"objectIndex":', html)

    def test_standalone_html_keeps_object_index_inline(self):
        payload = materialize(self.snapshot, self.facts, self.doc)
        output = Path(self.tmp.name) / "standalone.html"
        publish(payload, output)
        html = output.read_bytes()
        self.assertIn(b'"objectIndex":', html)
        self.assertNotIn(b'"objectIndexUrl"', html)

    def test_server_serves_versioned_object_index_route(self):
        from archreader.projects import Projects
        from archreader.server import Handler
        from http.server import ThreadingHTTPServer

        payload = materialize(self.snapshot, self.facts, self.doc)
        root = Path(self.tmp.name) / "projects"
        app = Projects(root)
        spec = {"id": "shop", "name": "Shop", "source": str(self.repo), "branch": ""}
        record = app.stage("demo", spec, self.doc, payload)

        site_dir = Path(self.tmp.name) / "site"
        site_dir.mkdir()

        class TestHandler(Handler):
            site = str(site_dir)

        server = ThreadingHTTPServer(("127.0.0.1", 0), TestHandler)
        server.projects = app
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        url = (
            f"http://127.0.0.1:{server.server_port}/architecture-reader/"
            f"p/demo/shop/object-index-v1.json?v={record['version']}"
        )
        with urlopen(url) as response:
            body = json.loads(response.read())
            self.assertEqual(response.status, 200)
            self.assertIn("application/json", response.headers["Content-Type"])
        self.assertEqual(body["commit"], self.snapshot.commit)

    def test_server_root_opens_the_only_project_and_serves_nothing_else(self):
        import http.client
        from archreader.projects import Projects
        from archreader.server import Handler
        from http.server import ThreadingHTTPServer

        payload = materialize(self.snapshot, self.facts, self.doc)
        app = Projects(Path(self.tmp.name) / "projects")

        def project(pid, rid):
            spec = {"id": rid, "name": rid, "source": str(self.repo), "branch": ""}
            record = app.stage(pid, spec, self.doc, payload)
            atomic(
                app.home(pid) / "project.json",
                json_bytes({"id": pid, "name": pid, "repos": [spec]}),
            )
            atomic(
                app.home(pid) / "published.json",
                json_bytes(
                    {"id": pid, "repos": {rid: record}, "summary": "", "edges": []}
                ),
            )

        project("demo", "shop")

        class TestHandler(Handler):
            pass  # No static site is configured.

        server = ThreadingHTTPServer(("127.0.0.1", 0), TestHandler)
        server.projects = app
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def fetch(path, headers=None):
            connection = http.client.HTTPConnection("127.0.0.1", server.server_port)
            connection.request("GET", path, headers=headers or {})
            response = connection.getresponse()
            result = response.status, response.getheader("Location"), response.read()
            connection.close()
            return result

        # The root leads to the only project's own address, where the page's relative
        # links (the object index among them) resolve under its repository folder.
        self.assertEqual(
            fetch("/architecture-reader/")[:2], (302, "/architecture-reader/p/demo/shop/")
        )
        self.assertEqual(
            fetch("/architecture-reader/index.html")[:2],
            (302, "/architecture-reader/p/demo/shop/"),
        )
        status, _, body = fetch("/architecture-reader/p/demo/shop/")
        self.assertEqual(status, 200)
        self.assertIn(b'"objectIndexUrl":"object-index-v1.json?v=', body)
        version = app.publication("demo")["repos"]["shop"]["version"]
        self.assertEqual(
            fetch(f"/architecture-reader/p/demo/shop/object-index-v1.json?v={version}")[0],
            200,
        )
        # Without --site the origin exposes the reader's routes only, never local files.
        self.assertEqual(fetch("/index.html")[0], 404)
        self.assertEqual(
            fetch("/.reader/projects/demo/snapshots/shop/x/payload.json")[0], 404
        )
        project("other", "extra")
        self.assertEqual(
            fetch("/architecture-reader/")[:2], (302, "/architecture-reader/projects/")
        )
        self.assertEqual(fetch("/architecture-reader/p/other/extra/")[0], 200)
        # A browser's statement of where a request started: another origin, even another
        # local port under the same site, is refused; the reader's own pages are not.
        for site, expected in (
            ("cross-site", 403),
            ("same-site", 403),
            ("same-origin", 200),
            ("none", 200),
        ):
            self.assertEqual(
                fetch("/architecture-reader/api/projects", {"Sec-Fetch-Site": site})[0],
                expected,
                site,
            )

    def test_pages_admit_no_script_but_their_own(self):
        import base64
        import hashlib
        import re
        from html import unescape

        from archreader.server import projects_page

        def policy_and_script(page):
            text = page.decode()
            policy = re.search(r'Content-Security-Policy" content="([^"]*)"', text)[1]
            (script,) = re.findall(r"<script>(.*?)</script>", text, re.S)
            return unescape(policy), script

        out = Path(self.tmp.name) / "csp.html"
        publish(materialize(self.snapshot, self.facts, self.doc), out)
        for page in (out.read_bytes(), projects_page()):
            policy, script = policy_and_script(page)
            digest = base64.b64encode(hashlib.sha256(script.encode()).digest())
            self.assertIn(f"script-src 'sha256-{digest.decode()}'", policy)
            self.assertNotIn("unsafe-inline", policy.split("style-src")[0])
            for directive in (
                "default-src 'none'",
                "connect-src 'self'",
                "base-uri 'none'",
                "form-action 'none'",
                "object-src 'none'",
            ):
                self.assertIn(directive, policy)
            self.assertNotIn(b"@@POLICY@@", page)
            self.assertNotIn(b"@@", page)

    def test_object_index_binds_python_and_typescript_objects(self):
        for path, text in {
            "src/shop/models.py": "class Plan:\n    total: int\n",
            "src/shop/service.py": (
                "from .models import Plan as OrderPlan\n\n"
                "class Service:\n"
                "    def run(self) -> OrderPlan:\n"
                "        return OrderPlan()\n"
            ),
            "ui/a.ts": "export class Widget {}\n",
            "ui/b.ts": (
                "import { Widget as Card } from './a';\n"
                "export class Controller { build(): Card { return new Card(); } }\n"
            ),
        }.items():
            target = self.repo / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text)
        self.git("add", ".")
        self.git("commit", "-qm", "add object reference fixtures")
        snap = Snapshot(self.repo, "HEAD")
        facts = compiler(snap, False)
        index = compile_objects(snap, facts)
        self.assertEqual(index["schema"], 1)
        self.assertEqual(index["commit"], snap.commit)
        file_ids = {row[0]: i for i, row in enumerate(facts["files"])}
        python_rows = index["refs"][file_ids["src/shop/service.py"]]
        self.assertEqual([row[2] for row in python_rows], ["Plan", "Plan"])
        self.assertEqual({row[3] for row in python_rows}, {"type", "call"})
        ts_rows = index["refs"][str(file_ids["ui/b.ts"])]
        self.assertEqual([row[2] for row in ts_rows], ["Widget", "Widget"])
        self.assertEqual({row[3] for row in ts_rows}, {"type", "call"})

    def test_statement_identity_and_symbol_query(self):
        self.assertEqual(len(self.facts["statements"]), 2)
        (edge,) = self.facts["imports"]
        self.assertEqual(edge[:2], ["src/shop/cart", "src/shop/tax"])
        self.assertEqual(len(edge[2]), 1)
        self.assertEqual(len(self.facts["statements"][edge[2][0]][3]), 2)
        explorer = Explorer(self.snapshot, self.facts)
        self.assertEqual(explorer.query("locate", "run")[0]["path"], "ui/b.ts")
        self.assertEqual(
            explorer.query("incoming", "src/shop/tax")[0]["example"]["first"], 1
        )

    def test_agent_binds_to_git_and_marks_unknown(self):
        explorer = Explorer(self.snapshot, self.facts)
        context, _ = explorer.room_context("src/shop")
        ref = next(
            row["sample"]["ref"] for row in context["members"] if row["name"] == "cart"
        )

        def propose(prompt):
            return {
                "groups": [
                    {
                        "name": "购物车",
                        "why": "汇总选择的商品",
                        "members": [
                            {"name": "cart", "why": "定义购物车实体", "ref": ref}
                        ],
                    }
                ]
            }

        doc = run_analysis(
            self.snapshot, self.facts, self.doc, "fixture", "src/shop", propose
        )
        payload = materialize(self.snapshot, self.facts, doc)
        self.assertEqual(payload["evidence"][ref]["blocks"][0][1][0], "class Cart:")
        groups = doc["packageAnalysis"]["floors"]["src/shop"]["groups"]
        self.assertEqual(groups[-1]["id"], "review")
        self.assertEqual(groups[-1]["members"], ["tax"])
        doc["evidence"][ref]["blob"] = "0" * 40
        with self.assertRaisesRegex(ReaderError, "文件版本发生变化"):
            materialize(self.snapshot, self.facts, doc)

    @patch("archreader.agent.ROOM_BATCH", 1)
    def test_large_directory_keeps_groups_and_evidence_across_batches(self):
        history = []

        def classify(prompt):
            context = json.loads(
                next(
                    line for line in prompt.splitlines() if line.startswith('{"room":')
                )
            )
            (entry,) = context["members"]
            history.append(context["knownGroups"])
            return {
                "groups": [
                    {
                        "name": "结算",
                        "why": "结算与税费",
                        "members": [
                            {
                                "name": entry["name"],
                                "why": "订单结算代码",
                                "ref": entry["sample"]["ref"],
                            }
                        ],
                    }
                ]
            }

        doc = run_analysis(
            self.snapshot, self.facts, self.doc, "fixture", "src/shop", classify
        )
        snapshot = materialize(self.snapshot, self.facts, doc)
        (group,) = snapshot["packageAnalysis"]["floors"]["src/shop"]["groups"]
        self.assertEqual(history, [[], ["结算"]])
        self.assertEqual(group["members"], ["cart", "tax"])
        self.assertEqual(len(group["refs"]), 2)

    def test_delivery_step_keeps_its_own_workflow_proof(self):
        examples = Explorer(self.snapshot, self.facts).architecture_context()[
            "examples"
        ]
        workflow = next(
            p["ref"]
            for p in examples
            if p and p["path"].startswith(".github/workflows/")
        )
        src = next(p["ref"] for p in examples if p and p["path"].endswith("cart.py"))
        response = {
            "nodes": [
                {
                    "id": "system",
                    "level": 1,
                    "name": "商店",
                    "description": "订单",
                    "boundary": "商店",
                    "ref": src,
                }
            ],
            "delivery": [
                {"name": "检查推送", "description": "收到 push 时触发", "ref": workflow}
            ],
        }
        doc = run_analysis(
            self.snapshot, self.facts, self.doc, "fixture", invoke=lambda _: response
        )
        payload = materialize(self.snapshot, self.facts, doc)
        self.assertEqual(payload["model"]["delivery"][0]["refs"], [workflow])
        self.assertEqual(
            payload["evidence"][workflow]["path"], ".github/workflows/build.yml"
        )
        response["delivery"][0]["ref"] = src
        with self.assertRaisesRegex(ReaderError, "交付步骤需要引用"):
            run_analysis(
                self.snapshot,
                self.facts,
                self.doc,
                "fixture",
                invoke=lambda _: response,
            )

    def test_compose_declaration_is_visible_in_generated_c2(self):
        (self.repo / "compose.yaml").write_text("services:\n  api:\n    build: .\n")
        self.git("add", "compose.yaml")
        self.git("commit", "-qm", "add deployable API")
        snap = Snapshot(self.repo, "HEAD")
        attempts = []

        def interpret(prompt):
            context = json.loads(
                next(
                    line
                    for line in prompt.splitlines()
                    if line.startswith('{"packages":')
                )
            )
            (service,) = context["composeServices"]
            proto = {
                "name": "商店",
                "description": "处理订单",
                "boundary": "商店",
                "ref": service["evidence"]["ref"],
            }
            nodes = [{**proto, "id": "system", "level": 1}]
            if attempts:
                nodes.append(
                    {**proto, "name": service["service"], "id": "api", "level": 2}
                )
            attempts.append(True)
            return {
                "query": None,
                "nodes": nodes,
                "edges": [
                    {
                        "from": "system",
                        "to": "api",
                        "verb": "提供",
                        "description": "提供 API 服务",
                        "ref": proto["ref"],
                    }
                ],
            }

        doc = run_analysis(
            snap, self.facts, initial(snap, "Shop"), "fixture", invoke=interpret
        )
        data = materialize(snap, self.facts, doc)
        self.assertEqual(len(attempts), 2)
        self.assertIn("api", data["model"]["levels"][1]["nodes"])
        self.assertTrue(data["model"]["edges"]["edge1"]["crossLevel"])
        self.assertTrue(all(not level["edges"] for level in data["model"]["levels"]))
        (ref,) = data["model"]["nodes"]["api"]["refs"]
        self.assertEqual(data["evidence"][ref]["blocks"][0][1][0].strip(), "api:")

    def test_published_file_survives_failed_rebuild(self):
        path = self.repo / "site/index.html"
        args = [
            str(ROOT / "reader"),
            "build",
            "--repo",
            str(self.repo),
            "--out",
            str(path),
        ]
        subprocess.run(args, check=True, capture_output=True)
        good = path.read_bytes()
        self.assertIn(b"\\u003c/script>", good)
        self.assertNotIn(b"@@NAME@@", good)
        old = self.repo / "prior.json"
        old.write_text(json.dumps(self.doc))
        (self.repo / "src/shop/tax/vat.py").write_text("class NewTax:\n    pass\n")
        self.git("add", "src/shop/tax/vat.py")
        self.git("commit", "-qm", "renamed tax")
        result = subprocess.run(
            [*args, "--analysis", str(old)], capture_output=True, check=False
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(path.read_bytes(), good)
        self.assertEqual(
            Explorer(self.snapshot, self.facts).query("read", "src/shop/tax/vat.py")[
                "lines"
            ][0],
            "class Tax:",
        )

    def test_files_dropped_by_directory_name_are_reported_and_can_be_kept(self):
        for path in (
            "tests/test_cart.py",
            "src/shop/build/tools.py",
            "vendor/lib.js",
            "docs/notes.md",
        ):
            target = self.repo / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text({"py": "x = 1\n", "js": "export {};\n"}.get(path[-2:], "# notes\n"))
        self.git("add", ".")
        self.git("commit", "-qm", "add excluded directories")
        snap = Snapshot(self.repo, "HEAD")
        facts = compiler(snap, False)
        self.assertEqual(facts["skippedDirs"], {"tests": 1, "build": 1, "vendor": 1})
        self.assertNotIn("src/shop/build/tools.py", {row[0] for row in facts["files"]})
        with (
            patch.dict(os.environ, {"ARCHREADER_KEEP_DIRS": "build, test"}),
            patch("archreader.index.SKIP", index.skip_dirs()),
        ):
            facts = compiler(snap, False)
        self.assertEqual(facts["skippedDirs"], {"tests": 1, "vendor": 1})
        self.assertIn("src/shop/build/tools.py", {row[0] for row in facts["files"]})

    def test_malformed_interpretation_names_the_field_to_fix(self):
        out = self.repo / "broken.html"
        base = {"schema": 1, "commit": self.snapshot.commit, "name": "Shop"}
        for broken, reason in (
            (base, "数据缺少必需的字段 'evidence'"),
            ({**base, "evidence": {"cart": "src/shop/cart/cart.py"}}, "数据结构与预期不符"),
        ):
            path = self.repo / "broken.json"
            path.write_text(json.dumps(broken))
            result = subprocess.run(
                [
                    str(ROOT / "reader"), "build", "--repo", str(self.repo),
                    "--analysis", str(path), "--out", str(out),
                ],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stderr.count("\n"), 1, result.stderr)
            self.assertIn("解读文件", result.stderr)
            self.assertIn(reason, result.stderr)
            self.assertFalse(out.exists())

    def test_reject_invented_source(self):
        def fabricated(prompt):
            return {
                "groups": [
                    {
                        "name": "结算",
                        "why": "结算",
                        "members": [{"name": "cart", "why": "结算", "ref": "unknown"}],
                    }
                ]
            }

        with self.assertRaisesRegex(ReaderError, "未知源码"):
            run_analysis(
                self.snapshot, self.facts, self.doc, "fixture", "src/shop", fabricated
            )


if __name__ == "__main__":
    unittest.main()
