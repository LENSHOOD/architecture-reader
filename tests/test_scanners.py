"""Regressions for version-bound multi-language scanning, review, and Sonar imports."""

import copy
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from test_projects import run_git

from archreader.agent import Explorer
from archreader.index import compiler
from archreader.projects import Projects
from archreader.publication import initial, materialize
from archreader.scan_merge import group_signals
from archreader.scanning import CASE_CLASH, scan, unambiguous, versions
from archreader.smell_catalog import build_catalog
from archreader.smells import review
from archreader.sonar_import import fetch_report, report_signals
from archreader.store import ReaderError, Snapshot, saved


def java_method(name):
    return (
        "class "
        + name
        + " {\n  int choose(int x) {\n"
        + "".join(f"    if (x == {i}) return {i + 9};\n" for i in range(22))
        + "    return 0;\n  }\n}\n"
    )


def sonar_report(snap):
    return {
        "project": "java",
        "revision": snap.commit,
        "version": "fixture",
        "analysis": "q1",
        "components": {"java:A.java": "A.java"},
        "issues": [
            {
                "key": "q-issue",
                "component": "java:A.java",
                "rule": "java:S3776",
                "message": "Review branches",
                "impacts": [{"softwareQuality": "MAINTAINABILITY", "severity": "HIGH"}],
                "textRange": {"startLine": 2, "endLine": 2},
            }
        ],
    }


class Tree:
    """The parts of a Git snapshot the scanner reads, for trees a checkout cannot hold."""

    commit = "f" * 40

    def __init__(self, blobs):
        self.blobs = {path: raw.encode() for path, raw in blobs.items()}
        self.tree = {
            path: (str(index) * 40, len(raw))
            for index, (path, raw) in enumerate(self.blobs.items())
        }

    def contents(self, paths):
        return [(path, self.blobs[path]) for path in paths]


def branches(name):
    body = "".join(f"  if (x == {i}) return {i + 9};\n" for i in range(22))
    return f"export function {name}(x) {{\n{body}  return 0;\n}}\n"


class ScanPathsTest(unittest.TestCase):
    """Case aliases: one spelling is scanned, the other is reported rather than failing."""

    def test_a_spelling_claimed_by_an_earlier_path_is_left_out(self):
        self.assertEqual(
            unambiguous(["Src/a.py", "src/b.py", "main.py"]),
            (["Src/a.py", "main.py"], {"src/b.py": "Src"}),
        )
        self.assertEqual(unambiguous(["a.py", "A.py"]), (["A.py"], {"a.py": "A.py"}))
        self.assertEqual(unambiguous(["X/y.py", "x"]), (["X/y.py"], {"x": "X"}))
        self.assertEqual(
            unambiguous(["pkg/Src/a.py", "pkg/src/b.py", "other/src/c.py"]),
            (["other/src/c.py", "pkg/Src/a.py"], {"pkg/src/b.py": "pkg/Src"}),
        )
        plain = ["a/b.py", "a/c.py", "d/e.py", "Tests/f.py"]
        self.assertEqual(unambiguous(plain), (["Tests/f.py", "a/b.py", "a/c.py", "d/e.py"], {}))

    def test_scan_reports_the_dropped_path_and_keeps_the_hits_of_the_rest(self):
        if not versions()["SonarJS"]:
            self.skipTest("安装 README 中的本地扫描器后运行")
        tree = Tree({"Src/choose.ts": branches("choose"), "src/other.ts": branches("other")})
        facts = {"files": [[path, 30, "pkg", []] for path in tree.tree]}
        offline = {"Lizard": None, "jscpd": None, "SonarJS": "fixture"}
        with patch("archreader.scanning.versions", return_value=offline):
            bundle = scan(tree, facts)
        engines = {engine["tool"]: engine for engine in bundle["engines"]}
        self.assertEqual(engines["Lizard"]["skipped"], {CASE_CLASH: 1})
        self.assertEqual(engines["SonarJS"]["skipped"], {CASE_CLASH: 1})
        self.assertEqual(bundle["languages"], {"TypeScript": 1})
        self.assertEqual(
            [(hit["sites"][0]["path"], hit["rule"]) for hit in bundle["hits"]],
            [("Src/choose.ts", "S3776")],
        )
        self.assertNotIn("invalid", engines["SonarJS"])

    def test_a_single_cased_tree_is_untouched(self):
        tree = Tree({"src/a.ts": branches("a"), "lib/b.ts": branches("b")})
        facts = {"files": [[path, 30, "pkg", []] for path in tree.tree]}
        offline = {"Lizard": None, "jscpd": None, "SonarJS": "fixture"}
        with patch("archreader.scanning.versions", return_value=offline):
            bundle = scan(tree, facts)
        self.assertEqual(bundle["languages"], {"TypeScript": 2})
        self.assertEqual(len(bundle["hits"]), 2)
        self.assertTrue(all(not engine["skipped"] for engine in bundle["engines"]))


class ScannerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.repo = self.root / "java"
        self.repo.mkdir()
        run_git(self.repo, "init")
        for name in ("A", "B"):
            (self.repo / (name + ".java")).write_text(java_method(name))
        run_git(self.repo, "add", ".")
        run_git(self.repo, "commit", "-m", "java fixture")
        self.snap = Snapshot(self.repo, "HEAD")
        self.facts = compiler(self.snap, False)
        (self.repo / "A.java").write_text("class Uncommitted {}\n")

    def test_equal_locations_preserve_each_original_ordinal_once(self):
        hit = {
            "kind": "complex-flow",
            "tool": "Lizard",
            "version": "fixture",
            "rule": "CCN",
            "sites": [{"path": "A.java", "start": 2, "end": 25, "symbol": "choose"}],
            "message": "first signal",
            "metrics": {"CCN": 20},
            "weight": 1,
        }
        hits = [
            hit,
            {**hit, "message": "another signal", "metrics": {"CCN": 21}},
            dict(hit),
        ]
        grouped = group_signals([], hits)
        report = {
            "commit": self.snap.commit,
            "findings": [],
            "reviewed": {},
            "rules": [
                {"kind": k, "candidates": len(rows), "reviewed": 0}
                for k, rows in grouped.items()
            ],
        }
        groups = build_catalog(self.snap, grouped, report, hits)["groups"]
        self.assertEqual(len(groups), 1)
        self.assertCountEqual([h["id"] for h in groups[0]["hits"]], range(3))

    def test_scan_excerpt_only_reads_archive_sites_at_the_published_commit(self):
        projects = Projects(self.root / "projects")
        pid, rid, version = "sample", "java", "a" * 32
        home = projects.home(pid)
        repo = home / "repos" / rid
        repo.parent.mkdir(parents=True)
        self.repo.rename(repo)
        folder = home / "snapshots" / rid / version
        folder.mkdir(parents=True)
        (folder / "payload.json").write_text(json.dumps({"commit": self.snap.commit}))
        site = {
            "path": "A.java",
            "start": 2,
            "end": 4,
            "blob": self.snap.tree["A.java"][0],
        }
        archive = {"commit": self.snap.commit, "signals": [{"sites": [site]}]}
        (folder / "scan.json").write_text(json.dumps(archive))
        excerpt = projects.scan_excerpt(pid, rid, version, 0, 0)
        self.assertEqual(excerpt["blocks"][0][1][0], "class A {")
        self.assertEqual(excerpt["line"], 2)
        for hit, location in [(-1, 0), (1, 0), (0, -1), (0, 2)]:
            with self.assertRaises(ReaderError):
                projects.scan_excerpt(pid, rid, version, hit, location)
        site["blob"] = "0" * 40
        (folder / "scan.json").write_text(json.dumps(archive))
        with self.assertRaisesRegex(ReaderError, "blob"):
            projects.scan_excerpt(pid, rid, version, 0, 0)
        cid = "sm-" + "1" * 16
        catalog = {
            "version": version,
            "commit": self.snap.commit,
            "groups": [{"id": cid, "sites": [site]}],
        }
        (folder / "candidates.json").write_text(json.dumps(catalog))
        for bad_id, location in [
            ("../A.java", 0),
            ("sm-" + "0" * 16, 0),
            (cid, -1),
            (cid, 1),
        ]:
            with self.assertRaises(ReaderError):
                projects.candidate_excerpt(pid, rid, version, bad_id, location)
        with self.assertRaisesRegex(ReaderError, "blob"):
            projects.candidate_excerpt(pid, rid, version, cid, 0)

    def test_java_only_uses_git_sources_and_preserves_raw_locations(self):
        self.assertEqual(
            (
                self.facts["indexed"],
                self.facts["frontendIndexed"],
                self.facts["sourceOnly"],
            ),
            (0, 0, 2),
        )
        self.assertTrue(
            Explorer(self.snap, self.facts).architecture_context()["examples"]
        )
        if not all(versions()[tool] for tool in ("Lizard", "jscpd")):
            self.skipTest("安装 README 中的本地扫描器后运行")
        source = sonar_report(self.snap)
        cache = self.root / "cache"
        bundle = scan(self.snap, self.facts, cache_dir=cache, sonar=source)
        status = {s["tool"]: s["status"] for s in bundle["engines"]}
        self.assertEqual(
            status,
            {
                "Lizard": "ok",
                "jscpd": "ok",
                "SonarJS": "not-applicable",
                "SonarQube": "ok",
            },
        )
        grouped = group_signals([], bundle["hits"])
        target = next(
            r for r in grouped["complex-flow"] if r["sites"][0]["path"] == "A.java"
        )
        self.assertEqual(
            {o["tool"] for o in target["origins"]}, {"Lizard", "SonarQube"}
        )
        self.assertTrue(grouped["duplicate"])
        self.assertTrue(
            all(
                s["blob"] == self.snap.tree[s["path"]][0]
                for hit in saved(cache / "reports" / (bundle["fingerprint"] + ".json"))[
                    "signals"
                ]
                for s in hit["sites"]
            )
        )

        def decide(prompt):
            cards = json.loads(
                next(
                    line
                    for line in prompt.splitlines()
                    if line.startswith('{"candidates":')
                )
            )["candidates"]
            decisions = []
            for c in cards:
                if c["id"] != target["id"]:
                    decisions.append({"id": c["id"], "verdict": "dismiss"})
                    continue
                self.assertEqual(
                    {o["rule"] for o in c["origins"]}, {"CCN", "java:S3776"}
                )
                self.assertIn("choose", c["samples"][0]["lines"][0])
                decisions.append(
                    {
                        "id": c["id"],
                        "verdict": "report",
                        "confidence": "medium",
                        "observation": "大量分支",
                        "impact": "顺序影响修改",
                        "action": "提取分派",
                        "refs": [c["samples"][0]["ref"]],
                    }
                )
            return {"reviews": decisions}

        catalog = {}
        report = review(
            self.snap, self.facts, [], "fixture", decide, scan=bundle, catalog=catalog
        )
        group = next(r for r in catalog["groups"] if r["id"] == target["id"])
        self.assertEqual(group["status"], "confirmed")
        self.assertEqual(group["tools"], ["Lizard", "SonarQube"])
        self.assertEqual(len(group["hits"]), 2)
        self.assertEqual(
            {bundle["hits"][h["id"]]["rule"] for h in group["hits"]},
            {"CCN", "java:S3776"},
        )
        doc = {**initial(self.snap, "java"), "smellReport": report}
        payload = materialize(self.snap, self.facts, doc)
        origin = next(
            o
            for o in payload["smellReport"]["findings"][0]["origins"]
            if o["tool"] == "SonarQube"
        )
        proof = payload["evidence"][origin["refs"][0]]
        self.assertEqual(proof["blocks"], [[2, ["  int choose(int x) {"]]])
        self.assertEqual(
            scan(self.snap, self.facts, cache_dir=cache, sonar=source)["fingerprint"],
            bundle["fingerprint"],
        )
        # Replacing a report on the same revision must invalidate previous verdicts.
        edited = copy.deepcopy(source)
        edited["issues"][0]["message"] = "More context"
        changed = scan(self.snap, self.facts, cache_dir=cache, sonar=edited)
        self.assertNotEqual(changed["fingerprint"], bundle["fingerprint"])
        called = []
        review(
            self.snap,
            self.facts,
            [],
            "fixture",
            lambda p: (called.append(p), decide(p))[1],
            scan=changed,
            previous=report,
        )
        self.assertTrue(called)
        doc["smellReport"]["findings"][0]["origins"][0]["sites"][0]["end"] = 9999
        with self.assertRaisesRegex(ReaderError, "扫描规则"):
            materialize(self.snap, self.facts, doc)

    def test_sonar_only_accepts_open_maintainability_at_valid_git_lines(self):
        report = sonar_report(self.snap)
        original = report["issues"][0]
        report["issues"] += [
            {**original, "resolution": "FIXED"},
            {**original, "impacts": [{"softwareQuality": "RELIABILITY"}]},
            {**original, "textRange": {"startLine": 999, "endLine": 999}},
            {**original, "component": "outside"},
        ]
        hits, summary = report_signals(report, self.snap.commit, {"A.java": 26})
        self.assertEqual(len(hits), 1)
        self.assertEqual(sum(summary["skipped"].values()), 4)
        with self.assertRaisesRegex(ReaderError, "提交"):
            report_signals(report, "wrong", {})
        with patch(
            "archreader.scanning.versions",
            return_value={"Lizard": None, "jscpd": None, "SonarJS": None},
        ):
            degraded = scan(self.snap, self.facts, sonar=report)
        self.assertEqual(
            [e["status"] for e in degraded["engines"]],
            ["unavailable", "unavailable", "not-applicable", "ok"],
        )

    def test_api_pages_and_rejects_analysis_that_changed_mid_export(self):
        from io import BytesIO
        from urllib.parse import parse_qs, urlsplit

        class Server:
            def __init__(self, changed=False):
                self.reads = 0
                self.changed = changed

            def open(server, request, timeout):
                route = urlsplit(request.full_url)
                params = parse_qs(route.query)
                if route.path.endswith("/project_analyses/search"):
                    server.reads += 1
                    result = {
                        "analyses": [
                            {
                                "revision": self.snap.commit,
                                "key": "new"
                                if server.changed and server.reads == 2
                                else "a",
                            }
                        ]
                    }
                elif route.path.endswith("/server/version"):
                    return BytesIO(b"2026.1")
                else:
                    self.assertEqual(
                        params["impactSoftwareQualities"], ["MAINTAINABILITY"]
                    )
                    self.assertEqual(params["branch"], ["main"])
                    page = int(params["p"][0])
                    start = (page - 1) * 500
                    result = {
                        "paging": {"total": 501},
                        "components": [],
                        "issues": [
                            {"key": str(i)} for i in range(start, min(start + 500, 501))
                        ],
                    }
                return BytesIO(json.dumps(result).encode())

        args = ("https://sonar.test", "p", "main", "mqr", self.snap.commit, None)
        with patch("archreader.sonar_import.build_opener", return_value=Server()):
            self.assertEqual(len(fetch_report(*args)["issues"]), 501)
        with (
            patch("archreader.sonar_import.build_opener", return_value=Server(True)),
            self.assertRaisesRegex(ReaderError, "新分析"),
        ):
            fetch_report(*args)
